import { evaluateEvalGate } from '@adf/experiment';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
  isEvaluationReportArtifact,
} from '@adf/kernel';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import {
  type CompilerArtifact,
  type CompilerOptExecutor,
  type CompilerOptSpec,
  createCompilerOptGraph,
} from './compiler-opt.js';

/** Owner-internal one-candidate benchmark, not a generic public fork API. */
export interface CompilerPromptPairPlan {
  readonly pairId: string;
  readonly spec: Omit<CompilerOptSpec, 'runId' | 'maxIterations' | 'routerThreshold'>;
  /** Owner-computed identity of the frozen policy, verification workload and tools. */
  readonly controlsDigest: string;
  readonly minImprovement: number;
  readonly prompts: { readonly baseline: string; readonly proposed: string };
}

type Arm = keyof CompilerPromptPairPlan['prompts'];
const arms = ['baseline', 'proposed'] as const;
const hexDigest = /^[a-f0-9]{64}$/;
function checkpointId(snapshot: { config: { configurable?: Record<string, unknown> } }) {
  const id = snapshot.config.configurable?.checkpoint_id;
  return typeof id === 'string' ? id : undefined;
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
  const identity = digest(['native-compiler-prompt-pair/v1', plan]);
  if (
    !plan.pairId ||
    !Number.isFinite(plan.minImprovement) ||
    plan.minImprovement <= 0 ||
    ![plan.controlsDigest, plan.spec.evalSpecDigest, ...Object.values(plan.prompts)].every(value =>
      hexDigest.test(value),
    ) ||
    plan.prompts.baseline === plan.prompts.proposed
  )
    throw new Error('Invalid or unchanged compiler prompt pair');
  const path = (arm: Arm | 'source') => ({
    configurable: { thread_id: digest([identity, arm]) },
    durability: 'sync' as const,
    recursionLimit: 16,
  });
  const spec = (arm: Arm | 'source'): CompilerOptSpec => ({
    ...plan.spec,
    runId: path(arm).configurable.thread_id,
    maxIterations: 1,
  });
  const refuse = async () => {
    throw new Error('This experiment stage cannot execute');
  };
  const source = createCompilerOptGraph(
    { prepare: controls.prepare, generate: refuse, evaluate: refuse, consume: refuse },
    saver,
    { interruptAfterPrepare: true },
  );
  const armGraph = (arm: Arm, readOnly = false) =>
    createCompilerOptGraph(
      readOnly
        ? { prepare: refuse, generate: refuse, evaluate: refuse, consume: refuse }
        : { ...controls.arm(arm, plan.prompts[arm]), prepare: refuse },
      saver,
    );

  async function sourceCheckpoint() {
    const snapshot = await source.getState(path('source'));
    const id = checkpointId(snapshot);
    if (
      !id ||
      canonicalJson(snapshot.next) !== canonicalJson(['generate']) ||
      snapshot.values.iteration !== 0 ||
      !snapshot.values.baseline ||
      canonicalJson(snapshot.values.spec) !== canonicalJson(spec('source'))
    )
      throw new Error('Compiler prompt pair requires the frozen post-prepare checkpoint');
    return { id, baseline: snapshot.values.baseline };
  }

  async function read(expectedCheckpoint?: string) {
    const anchor = await sourceCheckpoint();
    if (expectedCheckpoint && expectedCheckpoint !== anchor.id)
      throw new Error('Compiler prompt pair checkpoint changed');
    const result = await Promise.all(
      arms.map(async arm => {
        const graph = armGraph(arm, true);
        const snapshot = await graph.getState(path(arm));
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
          snapshot.values.experimentSourceCheckpoint !== anchor.id ||
          !candidate ||
          !evaluation ||
          !endReason ||
          canonicalJson(baseline) !== canonicalJson(anchor.baseline) ||
          canonicalJson(actualSpec) !== canonicalJson(spec(arm)) ||
          evaluation.evalSpecDigest !== plan.spec.evalSpecDigest
        )
          throw new Error('Compiler prompt pair has no comparable terminal evidence');
        return { arm, candidate, evaluation, checkpoint: checkpointId(snapshot) };
      }),
    );
    return { identity, sourceCheckpoint: anchor.id, baseline: result[0]!, proposed: result[1]! };
  }

  async function run() {
    if (!checkpointId(await source.getState(path('source'))))
      await source.invoke({ spec: spec('source') }, path('source'));
    const anchor = await sourceCheckpoint();
    for (const arm of arms) {
      const graph = armGraph(arm);
      const existing = await graph.getState(path(arm));
      let config = existing.config;
      if (!checkpointId(existing)) {
        // Seed the branch only from the owner-read, immutable source checkpoint.
        config = await graph.updateState(
          path(arm),
          {
            spec: spec(arm),
            baseline: anchor.baseline,
            iteration: 0,
            incumbent: null,
            endReason: null,
            experimentSourceCheckpoint: anchor.id,
          },
          'prepare',
        );
      } else if (
        existing.values.experimentSourceCheckpoint !== anchor.id ||
        canonicalJson(existing.values.spec) !== canonicalJson(spec(arm)) ||
        canonicalJson(existing.values.baseline) !== canonicalJson(anchor.baseline)
      ) {
        throw new Error('Compiler prompt branch has changed');
      }
      if (!config.configurable || !checkpointId({ config }))
        throw new Error('Missing compiler arm checkpoint');
      if (!checkpointId(existing) || existing.next.length)
        await graph.invoke(null, {
          ...path(arm),
          configurable: config.configurable,
        });
    }
    return read(anchor.id);
  }

  async function compare(
    expectedCheckpoint: string,
    loadReport: (ref: CompilerArtifact) => Promise<ArtifactRef>,
  ) {
    const pair = await read(expectedCheckpoint);
    async function report(arm: typeof pair.baseline) {
      const { candidate, evaluation } = arm;
      const ref = await loadReport(evaluation.ref);
      if (
        !isEvaluationReportArtifact(ref) ||
        ref.id !== evaluation.ref.id ||
        ref.version !== evaluation.ref.version ||
        ref.digest !== evaluation.ref.digest ||
        ref.producerAttemptId !== evaluation.attemptId ||
        ref.evalReport.candidatePointer.id !== candidate.ref.id ||
        ref.evalReport.candidatePointer.version !== candidate.ref.version ||
        ref.evalReport.candidatePointer.digest !== candidate.ref.digest ||
        ref.evalReport.generatorEnvelopeDigest !== candidate.envelopeDigest ||
        ref.evalReport.evalSpecDigest !== plan.spec.evalSpecDigest ||
        ref.evalReport.evaluator.id !== 'shell-evaluator' ||
        ref.evalReport.evaluator.version !== 1 ||
        ref.evalReport.evaluator.envelopeDigest !== evaluation.evaluatorEnvelopeDigest ||
        ref.evalReport.hardGatePassed !== evaluation.hardPassed ||
        canonicalJson(ref.evalReport.metrics) !== canonicalJson(evaluation.metrics)
      )
        throw new Error('Compiler prompt report does not match its committed evaluation');
      return ref;
    }
    const [before, after] = await Promise.all([report(pair.baseline), report(pair.proposed)]);
    if (!before.evalReport.hardGatePassed || !after.evalReport.hardGatePassed)
      return {
        comparable: false as const,
        reason: 'hard_gate_failed',
        sourceCheckpoint: pair.sourceCheckpoint,
      };
    return {
      comparable: true as const,
      sourceCheckpoint: pair.sourceCheckpoint,
      verdict: evaluateEvalGate(
        {
          gateId: identity,
          evalSpecDigest: plan.spec.evalSpecDigest,
          objectiveMetric: plan.spec.metric,
          direction: plan.spec.direction,
          minImprovement: plan.minImprovement,
        },
        before,
        after,
      ),
    };
  }

  return { run, read, compare };
}
