import { readFileSync } from 'node:fs';
import { freezeComparison } from '../../packages/experiment/dist/index.js';
import {
  computeCanonicalDigest as digest,
  normalizeJsonValue,
} from '../../packages/kernel/dist/index.js';
import { deploymentRecord, evaluationNode } from '../../packages/runtime/dist/host/index.js';
import { compilerOptWorkerOperations } from '../../examples/compiler-opt/operations.mjs';
import {
  createCompilerPromptCohort,
  readCompilerPromptReport,
} from '../../examples/compiler-opt/prompt-pair.mjs';
import { compilerOptWorkflow } from '../../examples/compiler-opt/workflow.mjs';

const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const moduleSource = readFileSync(new URL(import.meta.url), 'utf8');

export function createCompilerWorkflowRule({
  minImprovement = 0.05,
  maxSingleTaskRegression = 0.05,
} = {}) {
  if (
    !Number.isFinite(minImprovement) ||
    minImprovement < 0 ||
    !Number.isFinite(maxSingleTaskRegression) ||
    maxSingleTaskRegression < 0 ||
    maxSingleTaskRegression > 1
  )
    throw new Error('Invalid compiler workflow thresholds');

  function evaluate(pairs) {
    let repaired = 0;
    const ratios = [];
    for (const { proposed } of pairs) {
      const speedup = proposed.metrics.speedup;
      if (proposed.passed !== true || !Number.isFinite(speedup) || speedup <= 0)
        return { decision: 'reject', reason: 'missing_proposed_speedup' };
    }
    for (const { baseline, proposed } of pairs) {
      if (!baseline.passed) {
        repaired++;
        continue;
      }
      const speedup = baseline.metrics.speedup;
      if (!Number.isFinite(speedup) || speedup <= 0)
        return { decision: 'reject', reason: 'missing_baseline_speedup' };
      ratios.push(proposed.metrics.speedup / speedup);
    }
    if (ratios.some(ratio => ratio < 1 - maxSingleTaskRegression))
      return { decision: 'reject', reason: 'task_regression' };
    const geomMean = ratios.length
      ? Math.exp(ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length)
      : null;
    if (repaired) {
      return geomMean === null || geomMean >= 1
        ? { decision: 'accept', reason: 'repaired_without_regression' }
        : { decision: 'reject', reason: 'speedup_regression' };
    }
    return geomMean !== null && geomMean >= 1 + minImprovement
      ? { decision: 'accept', reason: 'geom_mean_improved' }
      : { decision: 'reject', reason: 'no_improvement' };
  }

  return {
    id: 'native-compiler-generalization',
    revision: digest([moduleSource, { minImprovement, maxSingleTaskRegression }]),
    allowFailedBaseline: true,
    requiredMetrics: [],
    evaluate,
  };
}

/** Freeze one post-prepare checkpoint. Reuse the existing compiler graph and trusted worker
 * for the two arms, including recovery, evidence verification and read-only memory. */
export async function prepareRuleCompilerHoldout(input) {
  const { worker, blobs, checkpointer, memory, controlsDigest } = input;
  if (worker.archive?.deployment === 'unisolated' || deploymentRecord(blobs.dataDir) !== undefined)
    throw new Error('Compiler holdouts require a standard deployment');
  const { prepareBaseline, generate, evaluate, consumeWinner } = input.nodes;
  const nodes = normalizeJsonValue({ prepareBaseline, generate, evaluate, consumeWinner });
  const { gate, source } = normalizeJsonValue({ gate: input.gate, source: input.source });
  const { objective } = input;
  if (nodes.generate.config.trajectory !== undefined)
    throw new Error('Development trajectory capture is forbidden on holdouts');
  if (
    !isDigest(controlsDigest) ||
    !isDigest(source.digest) ||
    gate.kind !== 'workflow' ||
    !isDigest(gate.rule) ||
    !isDigest(gate.evalSpecDigest) ||
    Object.keys(gate).length !== 3 ||
    nodes.evaluate.config.evalSpecDigest !== gate.evalSpecDigest ||
    objective.metric !== 'speedup' ||
    objective.direction !== 'maximize' ||
    (nodes.generate.config.memory !== undefined) !== !!memory ||
    (memory && !memory.readOnly)
  )
    throw new Error('Invalid compiler holdout controls or writable memory');
  const development = normalizeJsonValue(input.developmentNode ?? generate);
  if (digest(evaluationNode(development)) !== digest(nodes.generate))
    throw new Error('Compiler development and validation generators differ');
  const options = memory ? { memory } : {};
  const operations = compilerOptWorkerOperations(worker, blobs, nodes, options);
  const memoryDigest = operations.memory?.digest;
  const identity = digest([
    'adf.compiler-rule-holdout/v1',
    controlsDigest,
    nodes,
    source,
    gate,
    objective,
    memoryDigest ?? null,
  ]);
  const cohort = createCompilerPromptCohort(
    identity,
    {
      source,
      metric: objective.metric,
      direction: objective.direction,
      evalSpecDigest: gate.evalSpecDigest,
    },
    checkpointer,
    operations.prepare,
    memoryDigest,
  );
  const sourceCheckpoint = await cohort.prepareSource();
  const holdout = {
    taskDigest: source.digest,
    sourceCheckpoint,
    controlsDigest: identity,
    gate,
    evaluator: nodes.evaluate.runner,
    ...(memoryDigest ? { memoryDigest } : {}),
  };

  async function pair(rsi, proposalId, mode) {
    const target = input.target ?? {
      workflow: compilerOptWorkflow.id,
      role: 'generate',
      node: development,
    };
    if (digest(target.node) !== digest(development)) throw new Error('Unexpected compiler target');
    const variants = rsi.variants(target, proposalId);
    const test = variants.tests.find(
      item =>
        item.sourceCheckpoint === sourceCheckpoint &&
        item.plan.controlsDigest === digest([identity, item.proposal]),
    );
    if (
      !test ||
      test.taskDigest !== source.digest ||
      test.plan.memoryDigest !== memoryDigest ||
      digest(test.plan.gate) !== digest(gate) ||
      digest(test.plan.evaluator) !== digest(nodes.evaluate.runner)
    )
      throw new Error('Unplanned compiler holdout');
    const { experimentDigest, plan } = test;
    if (freezeComparison(plan).experimentDigest !== experimentDigest)
      throw new Error('RSI experiment mismatch');
    async function measure(side) {
      const revision = variants[side];
      const variantDigest = digest(revision.node);
      if (variantDigest !== plan.variants[side]) throw new Error('RSI variant mismatch');
      const key = digest([experimentDigest, side]);
      if (mode === 'execute') {
        for (const text of revision.texts) await blobs.putBytes(Buffer.from(text));
      }
      // A lost acknowledgement permits a terminal read, never a resume or new dispatch.
      const arm =
        mode === 'recover'
          ? await cohort.readArm(key, sourceCheckpoint)
          : await cohort.runArm(key, sourceCheckpoint, () =>
              compilerOptWorkerOperations(
                worker,
                blobs,
                { ...nodes, generate: revision.node },
                options,
              ),
            );
      const report = await readCompilerPromptReport(arm, gate.evalSpecDigest, ref =>
        worker.resolveArtifact(ref),
      );
      return {
        candidate: arm.candidate,
        evaluation: arm.evaluation,
        report,
        sourceCheckpoint,
        experimentDigest,
        variantDigest,
      };
    }
    return { baseline: await measure('baseline'), proposed: await measure('proposed') };
  }

  return {
    holdout: structuredClone(holdout),
    run: (readerSource, id) => pair(readerSource, id, 'execute'),
    recover: (id, readerSource) => pair(readerSource, id, 'recover'),
  };
}
