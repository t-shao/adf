import { isEvalGateSpec } from '@adf/experiment';
import {
  type ArtifactPointer,
  computeCanonicalDigest as digest,
  normalizeJsonValue,
} from '@adf/kernel';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import { isDigest } from '../host/feedback/scope.js';
import { evaluationNode } from '../host/rsi/assets.js';
import type { Holdout, HoldoutPair, HoldoutSource } from '../host/rsi/gate.js';
import { deploymentRecord } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import { createCompilerPromptCohort, readCompilerPromptReport } from './compiler-prompt-pair.js';
import type { WorkflowMemory } from './feedback.js';
import { compilerOptWorkerOperations, type WorkflowWorker } from './worker-operations.js';

interface CompilerHoldoutInput {
  readonly source: ArtifactPointer;
  readonly nodes: Parameters<typeof compilerOptWorkerOperations>[2];
  /** Original RSI target when development alone records a trajectory. */
  readonly developmentNode?: CompilerHoldoutInput['nodes']['generate'];
  readonly gate: Holdout['gate'];
  readonly controlsDigest: string;
  readonly worker: WorkflowWorker;
  readonly blobs: BlobStore;
  readonly checkpointer: BaseCheckpointSaver;
  readonly memory?: WorkflowMemory;
}

/** Freeze one post-prepare checkpoint. Reuse the existing compiler graph and trusted worker
 * for the two arms, including recovery, evidence verification and read-only memory. */
export async function prepareCompilerHoldout(input: CompilerHoldoutInput) {
  const { worker, blobs, checkpointer, memory, controlsDigest } = input;
  if (worker.archive?.deployment === 'unisolated' || deploymentRecord(blobs.dataDir) !== undefined)
    throw new Error('Compiler holdouts require a standard deployment');
  const { prepareBaseline, generate, evaluate, consumeWinner } = input.nodes;
  const nodes = normalizeJsonValue({ prepareBaseline, generate, evaluate, consumeWinner });
  const { gate, source } = normalizeJsonValue({ gate: input.gate, source: input.source });
  if (nodes.generate.config.trajectory !== undefined)
    throw new Error('Development trajectory capture is forbidden on holdouts');
  if (
    !isDigest(controlsDigest) ||
    !isDigest(source.digest) ||
    !isEvalGateSpec(gate) ||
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
    'adf.compiler-holdout/v1',
    controlsDigest,
    nodes,
    source,
    gate,
    memoryDigest ?? null,
  ]);
  const cohort = createCompilerPromptCohort(
    identity,
    {
      source,
      metric: gate.objectiveMetric,
      direction: gate.direction,
      evalSpecDigest: gate.evalSpecDigest,
    },
    checkpointer,
    operations.prepare,
    memoryDigest,
  );
  const sourceCheckpoint = await cohort.prepareSource();
  const holdout: Holdout = {
    taskDigest: source.digest,
    sourceCheckpoint,
    controlsDigest: identity,
    gate,
    evaluator: nodes.evaluate.runner,
    ...(memoryDigest ? { memoryDigest } : {}),
  };

  async function pair(
    rsi: HoldoutSource,
    proposalId: string,
    mode: 'execute' | 'recover',
  ): Promise<HoldoutPair> {
    const target = { workflow: 'compiler-opt', role: 'generate', node: development };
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
    async function measure(side: 'baseline' | 'proposed') {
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
    run: (reader: HoldoutSource, id: string) => pair(reader, id, 'execute'),
    recover: (id: string, reader: HoldoutSource) => pair(reader, id, 'recover'),
  };
}
