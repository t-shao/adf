import assert from 'node:assert/strict';
import { join } from 'node:path';
import { computeCanonicalDigest } from '../../packages/kernel/dist/index.js';
import { createCompilerPromptCohort, createCompilerPromptPair, readCompilerPromptReport } from '../../packages/runtime/dist/native/compiler-prompt-pair.js';
import { baselinePrompt, checkPrompt, metric, minImprovement, sourceDigest } from './workflow.mjs';
import { digest } from '../stage3a-benchmark-a-real/host.mjs';

/** The benchmark owns the plan and quota; the adapter supplies scoped execution and persisted reports. */
export async function nativeAcceptance(host, ledger, chosen) {
  const adapter = host.nativeAcceptance;
  if (!adapter) throw new Error('Missing native GEPA acceptance adapter');
  const proposedPrompt = checkPrompt(chosen.request.prompt);
  const workload = host.workloads.holdout;
  const prompts = { baseline: digest(baselinePrompt), proposed: digest(proposedPrompt) };
  const plan = {
    pairId: 'gepa-compiler-prompt-holdout-v1',
    spec: {
      source: await adapter.source(sourceDigest),
      evalSpecDigest: workload.digest,
      metric,
      direction: 'maximize',
    },
    controlsDigest: computeCanonicalDigest([
      workload.digest, sourceDigest, host.settings, adapter.identity, chosen.result.runId,
    ]),
    prompts,
    minImprovement,
  };
  assert.equal(plan.spec.source.digest, sourceDigest);
  const reservation = ledger.freeze('native-acceptance-plan', plan);
  const path = join(host.directory, 'native-acceptance.sqlite');
  const open = readOnly => adapter.open(path, {
    readOnly, workload, plan: reservation,
    ...(readOnly ? {} : { prompts: { baseline: baselinePrompt, proposed: proposedPrompt } }),
  });
  const expected = ledger.read('native-acceptance-checkpoint');
  for (const arm of ['baseline', 'proposed']) {
    const request = { backend: 'native-prompt-pair/v1', planDigest: computeCanonicalDigest(plan), promptDigest: prompts[arm] };
    const preexisting = ledger.rows(arm)[0];
    if (preexisting) assert.deepEqual(preexisting.request, request);
    else assert.equal(ledger.reserve(arm, request), 1);
  }
  if (!expected) {
    const active = await open(false);
    try {
      const pair = createCompilerPromptPair(reservation, active.saver, active.controls);
      const result = await pair.run();
      ledger.freeze('native-acceptance-checkpoint', { id: result.sourceCheckpoint });
    } finally {
      await active.close();
    }
  }
  const checkpoint = ledger.read('native-acceptance-checkpoint').id;

  async function reopen() {
    const opened = await open(true);
    try {
      const refuse = async () => { throw new Error('Native GEPA verification must not execute'); };
      const pair = createCompilerPromptPair(reservation, opened.saver, { prepare: refuse, arm: refuse });
      const result = await pair.read(checkpoint);
      const comparison = await pair.compare(checkpoint, opened.loadReport);
      const evidence = async arm => {
        const part = result[arm];
        const report = await opened.loadReport(part.evaluation.ref);
        return {
          runId: arm,
          candidateDigest: part.candidate.ref.digest,
          reportDigest: report.digest,
          hardGatePassed: report.evalReport.hardGatePassed,
          metrics: report.evalReport.metrics,
          ...(report.evalReport.failureCategory ? { failureCategory: report.evalReport.failureCategory } : {}),
        };
      };
      return { before: await evidence('baseline'), after: await evidence('proposed'), comparison };
    } finally {
      await opened.close();
    }
  }

  const result = await reopen();
  assert.deepEqual(await reopen(), result);
  for (const [side, value] of [['baseline', result.before], ['proposed', result.after]]) {
    const prior = ledger.rows(side)[0].result;
    if (prior) assert.deepEqual(prior, value);
    else ledger.finish(side, 1, value);
  }
  return {
    ...result,
    backend: 'native-prompt-pair/v1',
    sourceCheckpoint: checkpoint,
    proposal: { evidenceRunIds: [chosen.result.runId], promptDigest: prompts.proposed },
    restartVerified: true,
  };
}

/** Development shares one frozen prefix; feedback contains no holdout evidence. */
export async function nativeDevelopment(host, ledger, { prompt, promptDigest, slot }) {
  const adapter = host.nativeAcceptance;
  if (!adapter || promptDigest !== digest(checkPrompt(prompt))) throw new Error('Invalid native development request');
  const workload = host.workloads.dev;
  const spec = {
    source: await adapter.source(sourceDigest),
    evalSpecDigest: workload.digest,
    metric,
    direction: 'maximize',
  };
  assert.equal(spec.source.digest, sourceDigest);
  const controlsDigest = computeCanonicalDigest([workload.digest, sourceDigest, host.settings, adapter.identity]);
  const identity = computeCanonicalDigest(['gepa-native-development/v1', spec, controlsDigest]);
  ledger.freeze('native-development-controls', { identity, spec });
  const path = join(host.directory, 'native-development.sqlite');
  const plan = {
    pairId: 'gepa-compiler-prompt-development-v1', spec, controlsDigest, minImprovement,
    prompts: { baseline: digest(baselinePrompt), proposed: promptDigest },
  };
  const opened = await adapter.open(path, {
    readOnly: false, workload, plan, prompts: { baseline: baselinePrompt, proposed: prompt },
  });
  try {
    const cohort = createCompilerPromptCohort(identity, spec, opened.saver, opened.controls.prepare);
    const sourceCheckpoint = await cohort.prepareSource();
    ledger.freeze('native-development-checkpoint', { id: sourceCheckpoint });
    const arm = await cohort.runArm(promptDigest, sourceCheckpoint,
      () => opened.controls.arm('proposed', promptDigest));
    const report = await readCompilerPromptReport(arm, workload.digest, opened.loadReport);
    return {
      runId: `dev-${slot}`, sourceCheckpoint,
      hardGatePassed: report.evalReport.hardGatePassed,
      metrics: report.evalReport.metrics,
      ...(report.evalReport.failureCategory ? { failureCategory: report.evalReport.failureCategory } : {}),
    };
  } finally {
    await opened.close();
  }
}
