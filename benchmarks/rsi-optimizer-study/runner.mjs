import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '../../packages/kernel/dist/index.js';
import { originalAsset } from '../../packages/runtime/dist/host/index.js';
import { runOptimizer } from './bridge.mjs';
import { summarizeEditTelemetry } from './metrics.mjs';
import { BudgetExhausted, buildStudySplit } from './study.mjs';

function feedback(result, attemptSlot) {
  const {
    score,
    hardPassed,
    failureStage,
    counterexample,
    diagnostics,
    atifSummary,
    generatedSummary,
  } = result;
  assert(Number.isFinite(score) && typeof hardPassed === 'boolean', 'Invalid development score');
  for (const text of [failureStage, counterexample]) {
    assert(
      text === null || (typeof text === 'string' && Buffer.byteLength(text) <= 4096),
      'Invalid ASI failure detail',
    );
  }
  for (const text of [diagnostics, atifSummary, generatedSummary]) {
    assert(typeof text === 'string' && Buffer.byteLength(text) <= 4096, 'Invalid ASI summary');
  }
  return {
    score,
    hardPassed,
    failureStage,
    counterexample,
    diagnostics,
    atifSummary,
    generatedSummary,
    attemptSlot,
  };
}

function developmentCallbacks(host, development, reflectionLimit) {
  const { ledger, target, topics, project, baselinePrompt } = host;
  const tasks = new Map(development.map(task => [task.taskId, task]));
  const known = new Set(ledger.proposals().map(row => row.prompt));
  function proposal(prompt) {
    assert(typeof prompt === 'string' && prompt.trim(), 'Expected a candidate Prompt');
    ledger.recordProposal(baselinePrompt, prompt);
    known.add(prompt);
  }

  async function evaluate(prompt, taskId) {
    const task = tasks.get(taskId);
    assert(task, 'Task outside development');
    // GEPA can evaluate a merged candidate without a mutation callback.
    if (prompt !== baselinePrompt && !known.has(prompt)) proposal(prompt);
    const entry = await ledger.evaluate(prompt, task.taskDigest, async attemptSlot => {
      const asi = feedback(await host.evaluate(prompt, taskId, attemptSlot), attemptSlot);
      const reportDigest = digest([prompt, task.taskDigest, asi]);
      const documentId = await project.observe({
        workflow: target.workflow,
        role: target.role,
        ...(target.contractDigest && { contractDigest: target.contractDigest }),
        topics,
        partition: 'development',
        runId: `study-${reportDigest}`,
        taskDigest: task.taskDigest,
        sourceDigest: task.sourceDigest,
        reportDigest,
        summary: `${taskId} score=${asi.score} hardPassed=${asi.hardPassed}`,
        fact: asi.diagnostics.trim() || asi.generatedSummary.trim() || 'Development evaluation',
      });
      return { asi, documentId };
    });
    return entry.asi;
  }

  async function reflect(modelInput) {
    assert(host.reflect, 'Missing owner reflection callback');
    if (ledger.spent().reflect >= reflectionLimit) throw new BudgetExhausted('reflect');
    return ledger.reflect(() => host.reflect(modelInput));
  }
  return { evaluate, reflect, proposal };
}

async function evaluateAll(callbacks, prompt, tasks) {
  const examples = [];
  for (const taskId of tasks) {
    const { generatedSummary, ...feedback } = await callbacks.evaluate(prompt, taskId);
    examples.push({
      Inputs: { taskId },
      'Generated Outputs': generatedSummary,
      Feedback: feedback,
    });
  }
  return examples;
}

function completionOrder(ledger, development, baselinePrompt, gepaBest) {
  const candidates = new Map();
  for (const { prompt, sequence } of ledger.proposals()) {
    if (candidates.has(prompt) || prompt === gepaBest) continue;
    const scores = development
      .map(task => ledger.cached(prompt, task.taskDigest)?.asi.score)
      .filter(score => score !== undefined);
    const mean = scores.length
      ? scores.reduce((sum, score) => sum + score, 0) / scores.length
      : Number.NEGATIVE_INFINITY;
    candidates.set(prompt, { prompt, sequence, mean });
  }
  const ranked = [...candidates.values()].sort(
    (left, right) => right.mean - left.mean || left.sequence - right.sequence,
  );
  const priority = [baselinePrompt];
  if (gepaBest && gepaBest !== baselinePrompt) priority.push(gepaBest);
  return [...priority, ...ranked.map(candidate => candidate.prompt)];
}

async function searchGepa(host, config, callbacks) {
  if (host.searchDriver) return host.searchDriver(config, callbacks);
  assert(host.python, 'Expected an isolated GEPA Python');
  return runOptimizer({
    python: host.python,
    config,
    callbacks,
    transcript: join(host.ledger.directory, `gepa-${randomUUID()}.ndjson`),
  });
}

async function search(host, config, callbacks, development) {
  const { arm, ledger, baselinePrompt } = host;
  const tasks = [...config.devFeedback, ...config.devPareto];
  if (arm === 'B3' || arm === 'B1-GEPA') {
    if (ledger.spent().dev >= ledger.limits.dev) return;
    // Preserve the original priority across interruptions during cohort completion.
    let prompts = ledger.read('gepaCompletion');
    if (!prompts) {
      if (!config.reflectionRemaining && !ledger.proposals().length) return;
      let completion;
      if (config.reflectionRemaining) {
        if (ledger.spent().reflect > 0) ledger.recordSearchRestart();
        try {
          completion = await searchGepa(host, config, callbacks);
        } catch (error) {
          if (!(error instanceof BudgetExhausted)) throw error;
        }
      }
      prompts = completionOrder(ledger, development, baselinePrompt, completion?.gepaBest?.prompt);
      ledger.freeze('gepaCompletion', prompts);
    }
    // Only full cohorts can compete for nomination.
    for (const prompt of prompts) {
      for (const task of tasks) await callbacks.evaluate(prompt, task);
    }
    return;
  }
  const examples = await evaluateAll(callbacks, baselinePrompt, tasks);
  if (arm === 'B0') return;
  for (const { prompt } of ledger.proposals()) {
    await evaluateAll(callbacks, prompt, tasks);
  }
  for (let round = 0; round < config.reflectionRemaining; round++) {
    const prompt = await callbacks.reflect({
      candidate: { prompt: baselinePrompt },
      feedback: { prompt: examples.slice(0, config.devFeedback.length) },
    });
    callbacks.proposal(prompt);
    await evaluateAll(callbacks, prompt, tasks);
  }
}

export function nominate(ledger, development, baselinePrompt) {
  let baselineFloor = Number.NEGATIVE_INFINITY;
  if (baselinePrompt !== undefined) {
    const baseEntries = development.map(task => ledger.cached(baselinePrompt, task.taskDigest));
    if (baseEntries.every(entry => entry?.asi.hardPassed)) {
      baselineFloor =
        baseEntries.reduce((sum, entry) => sum + entry.asi.score, 0) / baseEntries.length;
    }
  }
  let best;
  for (const { prompt, sequence } of ledger.proposals()) {
    const entries = development.map(task => ledger.cached(prompt, task.taskDigest));
    if (entries.some(entry => !entry?.asi.hardPassed)) continue;
    const mean = entries.reduce((sum, entry) => sum + entry.asi.score, 0) / entries.length;
    if (!(mean > baselineFloor)) continue;
    if (!best || mean > best.mean) {
      best = { prompt, sequence, mean, evidence: entries.map(entry => entry.documentId) };
    }
  }
  return best;
}

function propose(host, split, best) {
  const { target, topics, baselinePrompt, project, holdouts, claim } = host;
  const asset = originalAsset(target.node, { kind: 'prompt' });
  return project.rsi.propose({
    target,
    topics,
    split,
    original: baselinePrompt,
    basis: 'observations',
    summary: claim.summary,
    change: { kind: 'prompt', text: best.prompt },
    hypothesis: {
      evidence: best.evidence.slice(0, 20),
      mechanism: claim.mechanism,
      prediction: claim.prediction,
      guard: claim.guard,
      asset: { kind: 'prompt', id: asset.id },
    },
    holdouts,
  });
}

async function review(host, proposalId) {
  const { rsi } = host.project;
  const prior = rsi
    .timeline(host.target)
    .find(event => event.kind === 'review' && event.proposalId === proposalId);
  if (prior) return { reviewId: prior.id, verdict: prior.verdict };
  const variants = rsi.variants(host.target, proposalId);
  const pairs = [];
  for (const test of variants.tests) {
    const trial = { proposalId, test, baseline: variants.baseline, proposed: variants.proposed };
    pairs.push(
      await rsi.runTrial(
        proposalId,
        test.taskDigest,
        () => host.run(trial),
        () => host.recover?.(trial),
      ),
    );
  }
  const { id, verdict } = rsi.review(proposalId, pairs);
  return { reviewId: id, verdict };
}

export async function runRsiOptimizerStudy(host) {
  const { arm, project, ledger, baselinePrompt, target, topics, holdouts, claim } = host;
  assert(['B0', 'B1', 'B1-GEPA', 'B2', 'B3'].includes(arm), 'Unknown study arm');
  const { split, development, devFeedback, devPareto } = buildStudySplit(host.splitOptions);
  const config = {
    baselinePrompt,
    devFeedback,
    devPareto,
    reflectionMinibatchSize: host.reflectionMinibatchSize ?? Math.min(2, devFeedback.length),
    useMerge: arm !== 'B1-GEPA' && (host.useMerge ?? false),
    maxMetricCalls: host.maxMetricCalls ?? ledger.limits.dev,
    mode: host.mode ?? 'offline',
  };
  assert(
    Number.isSafeInteger(config.reflectionMinibatchSize) &&
      config.reflectionMinibatchSize > 0 &&
      config.reflectionMinibatchSize <= devFeedback.length,
    'Invalid reflection minibatch size',
  );
  assert(
    Number.isSafeInteger(config.maxMetricCalls) && config.maxMetricCalls >= 0,
    'Invalid metric budget',
  );
  ledger.freeze('study', { arm, target, topics, split, config, holdouts, claim });
  project.rsi.registerSplit(split);
  let nomination = ledger.read('nomination');
  if (!nomination) {
    const limit =
      arm === 'B1' || arm === 'B1-GEPA'
        ? Math.min(1, ledger.limits.reflect)
        : ledger.limits.reflect;
    const callbacks = developmentCallbacks(host, development, limit);
    const reflectionRemaining = limit - ledger.spent().reflect;
    try {
      await search(host, { ...config, reflectionRemaining }, callbacks, development);
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
    }
    const best = nominate(ledger, development, baselinePrompt);
    if (best) {
      const proposal = propose(host, split, best);
      nomination = { proposalId: proposal.id, sequence: best.sequence, mean: best.mean };
      ledger.freeze('nomination', nomination);
    }
  }
  const entries = ledger.telemetry();
  const searchRestarts = ledger.searchRestarts();
  const report = {
    arm,
    searchRestarts,
    searchRestarted: searchRestarts > 0,
    budgetSpent: ledger.spent(),
    editTelemetry: { entries, ...summarizeEditTelemetry(entries) },
  };
  if (!nomination) return { ...report, verdict: 'no_candidate' };
  const decision = await review(host, nomination.proposalId);
  return { ...report, ...nomination, ...decision };
}
