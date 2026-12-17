import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, computeCanonicalDigest } from '../../packages/kernel/dist/index.js';
import { digest } from '../digest.mjs';
import { runOptimizer } from './bridge.mjs';
import { Ledger, limits, lockDirectory } from './ledger.mjs';
import { nativeAcceptance, nativeDevelopment } from './native-acceptance.mjs';
import {
  baselinePrompt,
  buildWorkflow,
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
  if (cached) return ok(feedback(cached.result));
  const slot = ledger.reserve('dev', { prompt, promptDigest });
  if (slot === undefined) return budget;

  if (host.nativeAcceptance) {
    const result = await nativeDevelopment(host, ledger, { prompt, promptDigest, slot });
    ledger.finish('dev', slot, result);
    return ok(feedback(result));
  }

  const { checkpointB, evaluateFork, fork, upload, withDriver } = await import('./adf.mjs');
  const { dev } = host.workloads;
  const original = buildWorkflow(dev.digest, host.settings, baselinePrompt);
  const candidate = buildWorkflow(dev.digest, host.settings, prompt);
  const result = await withDriver(host, [original, candidate], async call => {
    await upload(call, dev, [baselinePrompt, prompt]);
    const checkpoint = await checkpointB(call, 'development-prefix', original);
    const runId = `dev-${slot}`;
    await fork(call, 'development-prefix', checkpoint, runId, candidate);
    return evaluateFork(call, runId, host.settings, promptDigest);
  });
  ledger.finish('dev', slot, result);
  return ok(feedback(result));
}

async function reflection(host, ledger, modelInput) {
  const slot = ledger.reserve('reflect', { inputDigest: computeCanonicalDigest(modelInput) });
  if (slot === undefined) return budget;
  const reply = checkPrompt(await host.reflect(modelInput, slot));
  ledger.finish('reflect', slot, { replyDigest: digest(reply) });
  return ok(reply);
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
      if (message.kind === 'reflect') return reflection(host, ledger, message.modelInput);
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

async function observeSide(call, ledger, side, runId, bundle, promptDigest, checkpoint, binding) {
  const request = { runId, bundleDigest: bundle.bundleDigest, promptDigest, ...binding };
  const existing = ledger.rows(side)[0];
  if (existing) {
    assert.deepEqual(existing.request, request);
  } else {
    assert.equal(ledger.reserve(side, request), 1);
  }
  const { evaluateFork, fork } = await import('./adf.mjs');
  await fork(call, 'acceptance-prefix', checkpoint, runId, bundle, binding);
  return async settings => {
    const result = await evaluateFork(call, runId, settings, promptDigest);
    if (!existing?.result) ledger.finish(side, 1, result);
    else assert.deepEqual(result, existing.result);
    return result;
  };
}

async function acceptance(host, ledger, chosen) {
  const { checkpointB, generatorPermissions, upload, verifyCAS, withDriver } = await import('./adf.mjs');
  const { get, put } = await import('../stage3a-benchmark-a-real/host.mjs');
  const { holdout } = host.workloads;
  const proposedPrompt = chosen.request.prompt;
  const baseline = buildWorkflow(holdout.digest, host.settings, baselinePrompt);
  const proposed = buildWorkflow(holdout.digest, host.settings, proposedPrompt);
  assert.notEqual(baseline.bundleDigest, proposed.bundleDigest);
  const proposal = {
    proposalId: 'compiler-prompt',
    baselineBundleDigest: baseline.bundleDigest,
    proposedBundleDigest: proposed.bundleDigest,
    evalSpecDigest: holdout.digest,
    targetChangeSummary: 'Change only step C Prompt asset',
    evidenceRunIds: [chosen.result.runId],
  };

  const result = await withDriver(host, [baseline, proposed], async call => {
    await upload(call, holdout, [baselinePrompt, proposedPrompt]);
    const checkpoint = await checkpointB(call, 'acceptance-prefix', baseline);
    const proposalDigest = await put(call, canonicalJson(proposal));
    const spec = {
      experimentId: proposal.proposalId,
      sourceRunId: 'acceptance-prefix',
      sourceCheckpointId: checkpoint.checkpointId,
      sourceEventSeq: checkpoint.sourceEventSeq,
      sourceBundleDigest: checkpoint.sourceBundleDigest,
      targetLoopPath: [],
      targetLoopNodeId: 'search',
      evalSpecManifestDigest: holdout.digest,
      permissionPolicyDigest: computeCanonicalDigest({ trustedExecution: true }),
      generatorPermissionPolicyDigest: computeCanonicalDigest(generatorPermissions(host.settings)),
      reportSelectionPolicy: 'final_incumbent_fresh_only',
      proposalRef: { proposalId: proposal.proposalId, blobDigest: proposalDigest },
      evalGateSpec: {
        gateId: 'speedup',
        evalSpecDigest: holdout.digest,
        objectiveMetric: metric,
        direction: 'maximize',
        requireBaselineHardGatePass: true,
        minImprovement,
      },
    };
    const experimentSpecDigest = await put(call, canonicalJson(spec));
    const params = {
      experimentSpecDigest,
      baselineRunId: 'acceptance-baseline',
      proposedRunId: 'acceptance-proposed',
    };
    ledger.freeze('acceptance', { proposalDigest, params });
    const left = await observeSide(
      call,
      ledger,
      'baseline',
      params.baselineRunId,
      baseline,
      digest(baselinePrompt),
      checkpoint,
      { experimentSpecDigest },
    );
    const right = await observeSide(
      call,
      ledger,
      'proposed',
      params.proposedRunId,
      proposed,
      digest(proposedPrompt),
      checkpoint,
      { experimentSpecDigest, proposalId: proposal.proposalId },
    );
    // Reserve and fork both sides, but run serially so their timing workloads do not contend.
    const before = await left(host.settings);
    const after = await right(host.settings);
    const comparison = await call('compare', params);
    const evidence = { proposalDigest, params, before, after, comparison };
    if (host.mode === 'offline') {
      const differentSpec = {
        ...spec,
        evalGateSpec: { ...spec.evalGateSpec, minImprovement: 0.06 },
      };
      const wrongDigest = await put(call, canonicalJson(differentSpec));
      evidence.mismatchParams = { ...params, experimentSpecDigest: wrongDigest };
      assert.notEqual(wrongDigest, experimentSpecDigest);
      evidence.mismatch = await call('compare', evidence.mismatchParams);
    }
    return evidence;
  });

  await withDriver(host, [], async call => {
    // Reopen the Driver before replaying the exact existing comparison and verifying the bytes.
    assert.deepEqual(await call('compare', result.params), result.comparison);
    if (result.mismatchParams) {
      assert.deepEqual(await call('compare', result.mismatchParams), result.mismatch);
    }
    assert.equal((await get(call, result.proposalDigest)).toString(), canonicalJson(proposal));
    await verifyCAS(call, [
      result.before.candidateDigest,
      result.before.reportDigest,
      result.after.candidateDigest,
      result.after.reportDigest,
    ]);
  });
  return { ...result, proposal, restartVerified: true };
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
    ...(host.nativeAcceptance ? { acceptanceBackend: 'native-prompt-pair/v1', developmentBackend: 'native-prompt-cohort/v1' } : {}),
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
  const result = host.nativeAcceptance
    ? await nativeAcceptance(host, ledger, chosen)
    : await acceptance(host, ledger, chosen);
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
  const unlock = lockDirectory(host.directory);
  try {
    const ledger = new Ledger(join(host.directory, 'budget.sqlite'));
    try {
      return await execute(host, ledger);
    } finally {
      ledger.close();
    }
  } finally {
    unlock();
  }
}
