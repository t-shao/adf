import type { ArtifactRef } from '@adf/kernel';
import type { BaseCheckpointSaver, StateSnapshot } from '@langchain/langgraph';
import type { BlobStore } from '../storage/blob-store.js';
import { createBugTriageGraph } from '../workflow/bug-triage.js';
import { createCompilerOptGraph } from '../workflow/compiler-opt.js';
import {
  bugTriageWorkerOperations,
  compilerOptWorkerOperations,
  type WorkflowWorker,
} from '../workflow/worker-operations.js';
import { advanceGraph, type GraphAction, type GraphSession } from './graph-session.js';
import type { MemoryRun } from './memory/run.js';
import type { CompilerSeed, RoundReader } from './rounds.js';
import { reviewAgent } from './runner-policy.js';

export interface BoundWorkflow {
  source: ArtifactRef;
  maxIterations: number;
  steps:
    | { kind: 'bug-triage'; nodes: Parameters<typeof bugTriageWorkerOperations>[1] }
    | (Parameters<typeof compilerOptWorkerOperations>[2] & {
        kind: 'compiler-opt';
        threshold?: number | undefined;
        evalSpec: {
          digest: string;
          manifest: { metric: string; direction: 'minimize' | 'maximize' };
        };
      });
}

export interface BoundRun extends Omit<GraphSession, 'recursionLimit'> {
  checkpointer: BaseCheckpointSaver;
  worker: WorkflowWorker;
  blobs: BlobStore;
  memory?: MemoryRun;
  seed?: CompilerSeed;
}

export function compilerSpec(workflow: BoundWorkflow, runId: string) {
  const { steps, source, maxIterations } = workflow;
  if (steps.kind !== 'compiler-opt') throw new Error('Expected a compiler task');
  const { evalSpec, threshold } = steps;
  return {
    runId,
    source,
    maxIterations,
    evalSpecDigest: evalSpec.digest,
    metric: evalSpec.manifest.metric,
    direction: evalSpec.manifest.direction,
    ...(threshold === undefined ? {} : { routerThreshold: threshold }),
  };
}

/** Built-in adapters accept already admitted roles. Callers supply the same trusted
 * worker and checkpointer they would give a custom graph. */
export async function executeBoundWorkflow(
  workflow: BoundWorkflow,
  run: BoundRun,
  request: GraphAction,
) {
  const { worker: port, runId, blobs, seed, memory, checkpointer } = run;
  const { steps, source, maxIterations } = workflow;
  const session = { ...run, recursionLimit: 3 * maxIterations + 10 };
  const options = memory ? { memory } : {};
  if (steps.kind === 'bug-triage') {
    if (seed) throw new Error('Invalid repair seed');
    const graph = createBugTriageGraph(
      bugTriageWorkerOperations(port, steps.nodes, options),
      checkpointer,
    );
    const state = await advanceGraph(graph, session, request, async () => ({
      runId,
      source: await port.recordIdentity(source),
      maxIterations,
    }));
    const { gate, snapshot } = state;
    return {
      ...state,
      getGraphAsync: () => graph.getGraphAsync(),
      result: {
        runId,
        workflow: steps.kind,
        status: gate ? 'waiting_approval' : (snapshot.values.outcome ?? 'pending'),
        ...(!gate && snapshot.next.length === 1 ? { nextStage: snapshot.next[0] } : {}),
        ...(gate
          ? {
              approval: {
                id: gate.id,
                value: gate.value,
                ...(!reviewAgent(gate.value) && snapshot.values.diagnosis
                  ? { diagnosis: await port.resolveIdentity(snapshot.values.diagnosis) }
                  : {}),
              },
            }
          : {}),
        ...(snapshot.values.candidate &&
        ['verified', 'budget_exhausted'].includes(snapshot.values.outcome)
          ? { candidate: await port.resolveIdentity(snapshot.values.candidate) }
          : {}),
      },
    };
  }

  const graph = createCompilerOptGraph(
    compilerOptWorkerOperations(port, blobs, steps, options),
    checkpointer,
    seed ? { start: seed } : {},
  );
  const state = await advanceGraph(graph, session, request, async () => {
    await port.recordIdentity(source);
    if (seed) {
      await port.recordIdentity(seed.baseline);
      if (seed.incumbent) {
        if (!seed.report) throw new Error('Missing archived evaluation');
        await port.recordIdentity(seed.incumbent.candidate.ref);
        await port.recordIdentity(seed.report);
      }
    }
    return { spec: compilerSpec(workflow, runId) };
  });
  const { snapshot, gate } = state;
  return {
    ...state,
    getGraphAsync: () => graph.getGraphAsync(),
    result: {
      runId,
      workflow: steps.kind,
      status: gate ? 'waiting_approval' : (snapshot.values.endReason ?? 'pending'),
      ...(gate ? { approval: { id: gate.id, value: gate.value, diagnosis: undefined } } : {}),
      ...(snapshot.next.length === 1 ? { nextStage: snapshot.next[0] } : {}),
      ...(snapshot.values.incumbent ? { winner: snapshot.values.incumbent } : {}),
      ...(snapshot.values.consumed ? { consumed: snapshot.values.consumed } : {}),
    },
  };
}

function workflowDelivery(
  workflow: BoundWorkflow,
  result: Awaited<ReturnType<typeof executeBoundWorkflow>>['result'],
  snapshot: StateSnapshot,
) {
  const end = snapshot.next.length === 0 && Boolean(snapshot.config.configurable?.checkpoint_id);
  const rounds = typeof snapshot.values.iteration === 'number' ? snapshot.values.iteration : 0;
  const usage = { rounds };
  const finish = (
    output?: { digest: string },
    metrics?: Readonly<Record<string, number>>,
    targetMet?: boolean,
  ) => ({
    usage,
    state: !end ? ('running' as const) : output ? ('delivered' as const) : ('failed' as const),
    ...(output && end ? { artifact: output.digest } : {}),
    ...(metrics && end ? { metrics } : {}),
    ...(targetMet === undefined || !end ? {} : { targetMet }),
  });
  if (result.workflow === 'bug-triage')
    return finish(result.status === 'verified' ? result.candidate : undefined);
  if (!result.consumed || !result.winner) return finish();
  if (
    result.consumed.digest !== result.winner.candidate.ref.digest ||
    !result.winner.evaluation.hardPassed
  )
    throw new Error('Invalid delivered evaluation');
  const target =
    workflow.steps.kind === 'compiler-opt' && workflow.steps.threshold !== undefined
      ? result.status === 'target_met'
      : undefined;
  return finish(result.consumed, result.winner.evaluation.metrics, target);
}

/** Publish only after checking the committed operations and their artifacts. */
export async function verifyWorkflowDelivery(
  workflow: BoundWorkflow,
  state: Awaited<ReturnType<typeof executeBoundWorkflow>>,
  rounds: RoundReader,
) {
  const { result, snapshot } = state;
  const delivery = workflowDelivery(workflow, result, snapshot);
  if (delivery.state !== 'delivered') return { delivery };
  const strategy =
    workflow.steps.kind === 'compiler-opt'
      ? await rounds.confirmDelivery(
          snapshot.values,
          compilerSpec(workflow, result.runId),
          workflow.steps,
        )
      : await rounds.confirmRepair(snapshot.values, workflow.steps.nodes);
  return { delivery, strategy };
}
