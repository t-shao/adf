import assert from 'node:assert/strict';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest } from '../../packages/kernel/dist/index.js';
import { linkWorkflowRun, traceOperation, traceDevelopment } from '../../packages/runtime/dist/host/index.js';
import { digest } from '../digest.mjs';
import { runOptimizer } from './bridge.mjs';
import { Ledger, limits, lockDirectory } from './ledger.mjs';
import { acceptance, measureDevelopment } from './acceptance.mjs';
import {
  baselinePrompt,
  checkPrompt,
  flags,
  holdoutCases,
  metric,
  minImprovement,
  sourceDigest,
  timeoutMs,
} from './workflow.mjs';

const ok = value => ({ status: 'ok', value });
const budget = { status: 'budget' };
const failureCategories = new Set(['candidate_compile_error', 'correctness_failed', 'timeout']);

function feedback(result) {
  const score = result.metrics[metric];
  if (result.hardGatePassed) {
    assert(Number.isFinite(score) && score > 0, 'Invalid development score');
    return { score };
  }
  return {
    score: 0,
    failureCategory: failureCategories.has(result.failureCategory)
      ? result.failureCategory
      : 'other',
  };
}

async function development(host, ledger, prompt) {
  const promptDigest = digest(checkPrompt(prompt));
  const cached = ledger
    .rows('dev')
    .find(row => row.request.promptDigest === promptDigest && row.result !== undefined);
  if (cached) return ok({ ...feedback(cached.result), attemptSlot: cached.slot });
  const slot = ledger.reserve('dev', { prompt, promptDigest });
  if (slot === undefined) return budget;

  return traceDevelopment(slot, async span => {
    const result = await measureDevelopment(host, ledger, { prompt, promptDigest, slot });
    ledger.finish('dev', slot, result);
    span.setAttribute('adf.outcome', result.hardGatePassed ? 'passed' : 'hard_gate_failed');
    return ok({ ...feedback(result), attemptSlot: slot });
  });
}

async function reflection(host, ledger, modelInput, sourceAttempt) {
  const attempt = Number.isSafeInteger(sourceAttempt) && ledger.rows('dev').some(
    row => row.slot === sourceAttempt && row.result !== undefined,
  ) ? sourceAttempt : undefined;
  const slot = ledger.reserve('reflect', {
    inputDigest: computeCanonicalDigest(modelInput),
    ...(attempt === undefined ? {} : { sourceAttempt: attempt }),
  });
  if (slot === undefined) return budget;
  return traceOperation('reflection', 'gepa', async span => {
    span.setAttribute('adf.reflection.slot', slot);
    if (attempt !== undefined) span.setAttribute('adf.development.attempt', attempt);
    try {
      const reply = checkPrompt(await host.reflect(modelInput, slot));
      ledger.finish('reflect', slot, { replyDigest: digest(reply) });
      span.setAttribute('adf.outcome', 'completed');
      return ok(reply);
    } catch (error) {
      if (error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError')
        span.setAttribute('adf.failure.kind', 'timeout');
      throw error;
    }
  });
}

async function search(host, ledger) {
  const recorded = ledger.read('gepa');
  if (recorded) return recorded;
  // A crash after GEPA announced an improvement may leave it unevaluated. Give the
  // recorded proposal its turn before spending any remaining reflection call.
  for (const proposal of ledger.proposals()) {
    if ((await development(host, ledger, proposal.prompt)).status === 'budget') break;
  }
  const spent = ledger.spent();
  if (spent.dev === limits.dev || spent.reflect === limits.reflect) {
    return ledger.freeze('gepa', { stop: 'owner_budget_on_resume' });
  }
  const result = await runOptimizer({
    python: host.python,
    config: {
      mode: host.mode,
      baselinePrompt,
      reflectionRemaining: limits.reflect - spent.reflect,
    },
    transcript: join(host.directory, 'optimizer.ndjson'),
    callback: message => {
      if (message.kind === 'evaluate') return development(host, ledger, message.prompt);
      if (message.kind === 'reflect') return reflection(host, ledger, message.modelInput, message.sourceAttempt);
      const prompt = checkPrompt(message.prompt);
      ledger.recordProposal(digest(prompt), prompt);
      return ok(null);
    },
  });
  return ledger.freeze('gepa', {
    version: result.gepaVersion,
    stop: result.stop,
    bestPromptDigest: result.gepaBest ? digest(result.gepaBest.prompt) : null,
  });
}

function select(ledger) {
  const baselineDigest = digest(baselinePrompt);
  const rows = ledger.rows('dev');
  const alternatives = rows.filter(row => row.request.promptDigest !== baselineDigest);
  const proposals = ledger.proposals();
  const earliest = new Map(proposals.map(row => [row.digest, row.sequence]));
  const rank = (left, right) =>
    feedback(right.result).score - feedback(left.result).score ||
    (earliest.get(left.request.promptDigest) ?? left.slot) -
      (earliest.get(right.request.promptDigest) ?? right.slot);
  const baseline = rows.find(row => row.result && row.request.promptDigest === baselineDigest);
  const chosen = alternatives.filter(row => row.result).sort(rank)[0];
  return {
    baseline,
    chosen,
    sawAlternative: alternatives.length > 0 || proposals.some(row => row.digest !== baselineDigest),
  };
}

function correctness(side) {
  const cases = holdoutCases();
  const metrics = side.metrics;
  const firstMismatch = cases.findIndex(
    shape =>
      shape.rows === metrics.failed_rows &&
      shape.columns === metrics.failed_columns &&
      Number.isSafeInteger(metrics.failed_row) &&
      metrics.failed_row >= 0 &&
      metrics.failed_row < shape.rows,
  );
  return cases.map((shape, index) => {
    if (metrics.equivalence_cases === 16 || (firstMismatch >= 0 && index < firstMismatch)) {
      return { ...shape, status: 'pass' };
    }
    if (index === firstMismatch) return { ...shape, status: 'fail', row: metrics.failed_row };
    const notRun = firstMismatch >= 0 || side.failureCategory === 'candidate_compile_error';
    return { ...shape, status: notRun ? 'not_run' : 'unknown' };
  });
}

function sideEvidence(side, mode) {
  const prefix = index =>
    Array.from({ length: 5 }, (_, sample) => side.metrics[`${index}_ms_${sample + 1}`]);
  const measured = mode === 'real' && side.hardGatePassed;
  if (measured) {
    assert(prefix('baseline').every(Number.isFinite) && prefix('candidate').every(Number.isFinite));
    assert.equal(side.metrics.equivalence_cases, 16);
    assert.equal(side.metrics.speedup, side.metrics.baselineMs / side.metrics.candidateMs);
  }
  const exactCases = mode === 'real' ? correctness(side) : null;
  const exactCasesPassed = exactCases?.some(item => item.status === 'unknown')
    ? null
    : (exactCases?.filter(item => item.status === 'pass').length ?? null);
  const failureStage =
    side.failureCategory === 'candidate_compile_error'
      ? 'compilation'
      : side.failureCategory === 'correctness_failed'
        ? exactCasesPassed === 16
          ? 'performance_checksum_or_execution'
          : 'numerical_equivalence'
        : null;
  return {
    ...side,
    exactCases,
    exactCasesPassed,
    failureStage,
    timingMs: measured
      ? {
          originalSamples: prefix('baseline'),
          candidateSamples: prefix('candidate'),
          originalMedian: side.metrics.baselineMs,
          candidateMedian: side.metrics.candidateMs,
          checksum: side.metrics.performance_checksum,
        }
      : null,
  };
}

function devEvidence(row) {
  return row
    ? { promptDigest: row.request.promptDigest, runId: row.result.runId, ...feedback(row.result) }
    : null;
}

async function execute(host, ledger) {
  const frozen = ledger.freeze('controls', {
    revision: 2,
    acceptanceBackend: 'prompt-pair/v1',
    developmentBackend: 'prompt-cohort/v1',
    mode: host.mode,
    settings: host.settings,
    manifests: {
      development: host.workloads.dev.digest,
      acceptance: host.workloads.holdout.digest,
    },
    sourceDigest,
    baselinePromptDigest: digest(baselinePrompt),
    minImprovement,
    flags,
    timeoutMs,
    limits,
    nodeC: {
      runner: 'codex@1',
      sandbox: 'read-only',
      activationMode: 'explicit',
      inputPort: 'draft',
      inputDelivery: 'stdin',
      outputPort: 'candidate',
      outputSource: 'final_message',
      maxIterations: 1,
    },
  });
  const gepa = await search(host, ledger);
  const { baseline, chosen, sawAlternative } = select(ledger);
  const common = {
    ...frozen,
    gepa,
    development: { baseline: devEvidence(baseline), proposed: devEvidence(chosen) },
  };
  if (!chosen) {
    const status =
      baseline && !sawAlternative && gepa.stop === 'finished' ? 'no_change' : 'search_incomplete';
    return { ...common, status, budgetSpent: ledger.spent() };
  }
  const result = await acceptance(host, ledger, chosen);
  const before = sideEvidence(result.before, host.mode);
  const after = sideEvidence(result.after, host.mode);
  if (before.timingMs && after.timingMs) {
    assert.equal(before.timingMs.checksum, after.timingMs.checksum);
  }
  return {
    ...common,
    status: 'compared',
    budgetSpent: ledger.spent(),
    acceptance: { ...result, before, after },
    speedupDelta:
      before.hardGatePassed && after.hardGatePassed
        ? after.metrics.speedup - before.metrics.speedup
        : null,
  };
}

export async function runExperiment(host) {
  mkdirSync(host.directory, { mode: 0o700, recursive: true });
  const format = join(host.directory, 'experiment-format');
  const version = 'adf.gepa/v1';
  const budget = join(host.directory, 'budget.sqlite');
  const resume = existsSync(format);
  if (resume !== existsSync(budget) || (resume && readFileSync(format, 'utf8') !== version))
    throw new Error('Unsupported experiment state. Use a new state directory.');
  const unlock = lockDirectory(host.directory);
  try {
    if (!existsSync(format)) writeFileSync(format, version, { flag: 'wx', mode: 0o600, flush: true });
    return await traceOperation('workflow', 'gepa-compiler-prompt', async () => {
      linkWorkflowRun(host.directory, 'gepa-compiler-prompt');
      const ledger = new Ledger(budget);
      try {
        return await execute(host, ledger);
      } finally {
        ledger.close();
      }
    });
  } finally {
    unlock();
  }
}
