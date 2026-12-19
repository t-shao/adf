import { type EvalGateSpec, freezeExperiment, verifyEvaluation } from '@adf/experiment';
import { type ArtifactRef, canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import { traceOperation } from '../observability/tracing.js';
import {
  type CompilerArtifact,
  type CompilerOptExecutor,
  type CompilerOptSpec,
  createCompilerOptGraph,
} from './compiler-opt.js';

/** Owner-internal one-candidate benchmark, not a generic public fork API. */
export interface CompilerPromptPairPlan {
  readonly pairId: string;
  readonly evaluator: { readonly id: string; readonly version: number };
  readonly limits?: EvalGateSpec['limits'];
  readonly spec: Omit<CompilerOptSpec, 'runId' | 'maxIterations' | 'routerThreshold'>;
  /** Owner-computed identity of the frozen policy, verification workload and tools. */
  readonly controlsDigest: string;
  /** If enabled, every arm must use this same read-only generator snapshot. */
  readonly memoryDigest?: string;
  readonly minImprovement: number;
  readonly prompts: { readonly baseline: string; readonly proposed: string };
}

type Arm = keyof CompilerPromptPairPlan['prompts'];
const arms = ['baseline', 'proposed'] as const;
const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function checkpointId(snapshot: { config: { configurable?: Record<string, unknown> } }) {
  const id = snapshot.config.configurable?.checkpoint_id;
  return typeof id === 'string' ? id : undefined;
}

/** Bounded owner benchmark: it can only seed one-candidate arms after prepare. */
export function createCompilerPromptCohort(
  identity: string,
  immutableSpec: CompilerPromptPairPlan['spec'],
  saver: BaseCheckpointSaver,
  prepare: CompilerOptExecutor['prepare'],
  memoryDigest?: string,
) {
  if (!isDigest(identity) || (memoryDigest !== undefined && !isDigest(memoryDigest)))
    throw new Error('Invalid compiler prompt cohort identity');
  const sourceSpec = structuredClone(immutableSpec);
  const path = (arm: string) => ({
    configurable: { thread_id: digest([identity, arm]) },
    durability: 'sync' as const,
    recursionLimit: 16,
  });
  const spec = (arm: string): CompilerOptSpec => ({
    ...sourceSpec,
    runId: path(arm).configurable.thread_id,
    maxIterations: 1,
  });
  const refuse = async () => {
    throw new Error('This experiment stage cannot execute');
  };
  const source = createCompilerOptGraph(
    { prepare, generate: refuse, evaluate: refuse, consume: refuse },
    saver,
    { interruptAfterPrepare: true },
  );
  const armGraph = (executor?: Omit<CompilerOptExecutor, 'prepare'>) =>
    createCompilerOptGraph(
      { ...(executor ?? { generate: refuse, evaluate: refuse, consume: refuse }), prepare: refuse },
      saver,
    );

  async function anchor(expected?: string) {
    const snapshot = await source.getState(path('source'));
    const id = checkpointId(snapshot);
    if (
      !id ||
      (expected && expected !== id) ||
      canonicalJson(snapshot.next) !== canonicalJson(['generate']) ||
      snapshot.values.iteration !== 0 ||
      !snapshot.values.baseline ||
      canonicalJson(snapshot.values.spec) !== canonicalJson(spec('source'))
    )
      throw new Error(
        'Compiler prompt pair checkpoint changed or lacks frozen post-prepare checkpoint',
      );
    return { id, baseline: snapshot.values.baseline };
  }

  async function prepareSource() {
    if (!checkpointId(await source.getState(path('source'))))
      await source.invoke({ spec: spec('source') }, path('source'));
    return (await anchor()).id;
  }

  function checkArm(arm: string) {
    if (!arm || arm === 'source') throw new Error('Invalid compiler prompt arm');
  }

  async function readArm(arm: string, sourceCheckpoint: string) {
    checkArm(arm);
    const original = await anchor(sourceCheckpoint);
    const snapshot = await armGraph().getState(path(arm));
    const {
      baseline,
      spec: actualSpec,
      iteration,
      candidate,
      evaluation,
      endReason,
    } = snapshot.values;
    if (
      snapshot.next.length ||
      iteration !== 1 ||
      snapshot.values.experimentSourceCheckpoint !== original.id ||
      !candidate ||
      candidate.memoryDigest !== memoryDigest ||
      !evaluation ||
      !endReason ||
      canonicalJson(baseline) !== canonicalJson(original.baseline) ||
      canonicalJson(actualSpec) !== canonicalJson(spec(arm)) ||
      evaluation.evalSpecDigest !== sourceSpec.evalSpecDigest
    )
      throw new Error('Compiler prompt arm has no comparable terminal evidence');
    return { arm, candidate, evaluation, checkpoint: checkpointId(snapshot) };
  }

  async function runArm(
    arm: string,
    sourceCheckpoint: string,
    executor: () => Omit<CompilerOptExecutor, 'prepare'>,
  ) {
    checkArm(arm);
    const original = await anchor(sourceCheckpoint);
    const existing = await armGraph().getState(path(arm));
    let config = existing.config;
    if (
      checkpointId(existing) &&
      (existing.values.experimentSourceCheckpoint !== original.id ||
        canonicalJson(existing.values.spec) !== canonicalJson(spec(arm)) ||
        canonicalJson(existing.values.baseline) !== canonicalJson(original.baseline))
    )
      throw new Error('Compiler prompt branch has changed');
    if (!checkpointId(existing) || existing.next.length) {
      const operations = executor();
      if (
        operations.memory?.digest !== memoryDigest ||
        (memoryDigest && operations.memory?.readOnly !== true)
      )
        throw new Error('Controlled arms require the same read-only memory snapshot');
      const graph = armGraph(operations);
      if (!checkpointId(existing)) {
        config = await graph.updateState(
          path(arm),
          {
            spec: spec(arm),
            baseline: original.baseline,
            iteration: 0,
            incumbent: null,
            endReason: null,
            experimentSourceCheckpoint: original.id,
          },
          'prepare',
        );
      }
      if (!config.configurable || !checkpointId({ config }))
        throw new Error('Missing compiler arm checkpoint');
      await graph.invoke(null, { ...path(arm), configurable: config.configurable });
    }
    return readArm(arm, sourceCheckpoint);
  }

  return {
    prepareSource,
    sourceCheckpoint: async (expected?: string) => (await anchor(expected)).id,
    runArm,
    readArm,
  };
}

type CompilerPromptArm = Awaited<
  ReturnType<ReturnType<typeof createCompilerPromptCohort>['readArm']>
>;
export async function readCompilerPromptReport(
  arm: CompilerPromptArm,
  evalSpecDigest: string,
  loadReport: (ref: CompilerArtifact) => Promise<ArtifactRef>,
) {
  const { candidate, evaluation } = arm;
  const ref = await loadReport(evaluation.ref);
  return verifyEvaluation(candidate, evaluation, evalSpecDigest, ref);
}

export function createCompilerPromptPair(
  input: CompilerPromptPairPlan,
  saver: BaseCheckpointSaver,
  controls: {
    readonly prepare: CompilerOptExecutor['prepare'];
    /** This trusted adapter may only change the fixed generator Prompt. */
    arm(label: Arm, promptDigest: string): Omit<CompilerOptExecutor, 'prepare'>;
  },
) {
  const plan = structuredClone(input);
  const identity = digest(['adf.compiler-prompt-pair/v1', plan]);
  if (
    !plan.pairId ||
    !Number.isFinite(plan.minImprovement) ||
    plan.minImprovement <= 0 ||
    ![plan.controlsDigest, plan.spec.evalSpecDigest, ...Object.values(plan.prompts)].every(
      isDigest,
    ) ||
    plan.prompts.baseline === plan.prompts.proposed
  )
    throw new Error('Invalid or unchanged compiler prompt pair');
  const experiment = freezeExperiment({
    controlsDigest: plan.controlsDigest,
    ...(plan.memoryDigest ? { memoryDigest: plan.memoryDigest } : {}),
    changeScope: 'generator.prompt',
    variants: plan.prompts,
    evaluator: plan.evaluator,
    gate: {
      gateId: identity,
      evalSpecDigest: plan.spec.evalSpecDigest,
      objectiveMetric: plan.spec.metric,
      direction: plan.spec.direction,
      minImprovement: plan.minImprovement,
      ...(plan.limits ? { limits: plan.limits } : {}),
    },
  });
  const cohort = createCompilerPromptCohort(
    identity,
    plan.spec,
    saver,
    controls.prepare,
    plan.memoryDigest,
  );

  async function read(expectedCheckpoint?: string) {
    const sourceCheckpoint = await cohort.sourceCheckpoint(expectedCheckpoint);
    const [baseline, proposed] = await Promise.all(
      arms.map(arm => cohort.readArm(arm, sourceCheckpoint)),
    );
    return { identity, sourceCheckpoint, baseline: baseline!, proposed: proposed! };
  }

  async function run() {
    return traceOperation('workflow', 'compiler-prompt-pair', async () => {
      const checkpoint = await cohort.prepareSource();
      for (const arm of arms)
        await cohort.runArm(arm, checkpoint, () => controls.arm(arm, plan.prompts[arm]));
      return read(checkpoint);
    });
  }

  async function compare(
    expectedCheckpoint: string,
    loadReport: (ref: CompilerArtifact) => Promise<ArtifactRef>,
  ) {
    return traceOperation('eval_gate', 'compiler-prompt-pair', async span => {
      const pair = await read(expectedCheckpoint);
      const load = async (label: Arm) => {
        const arm = pair[label];
        return {
          experimentDigest: experiment.experimentDigest,
          variantDigest: plan.prompts[label],
          sourceCheckpoint: pair.sourceCheckpoint,
          candidate: arm.candidate,
          evaluation: arm.evaluation,
          report: await loadReport(arm.evaluation.ref),
        };
      };
      const [before, after] = await Promise.all([load('baseline'), load('proposed')]);
      const comparison = experiment.compare(before, after);
      span.setAttribute(
        'adf.outcome',
        comparison.comparable ? comparison.verdict.decision : comparison.reason,
      );
      return {
        ...comparison,
        sourceCheckpoint: pair.sourceCheckpoint,
        experimentDigest: experiment.experimentDigest,
      };
    });
  }

  return { run, read, compare };
}
