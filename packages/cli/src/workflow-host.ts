import { join } from 'node:path';
import type { ArtifactPointer } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  type BoundRun,
  createHostCompiler,
  createLocalWorker,
  executeBoundWorkflow,
  type GraphAction,
  localCodexNotice,
  ReceiptStore,
  RoundReader,
  RunArchive,
  readMemoryActivity,
  readMemoryCatalog,
  type Suggestion,
  unisolatedFacts,
  unisolatedNotice,
  verifyWorkflowDelivery,
  workflowWorker,
} from '@adf/runtime/host';
import { openCheckpoints } from './checkpoints.js';
import type { ForkPoint, ForkRequest } from './exploration.js';
import { taskSummary } from './task-request.js';
import type { Fingerprints } from './workflow-definition.js';
import type { WorkflowManifest } from './workflow-directory.js';
import { openWorkflowDirectory, type WorkflowHostRequest } from './workflow-directory.js';
import { type InspectionOptions, inspectRun } from './workflow-inspection.js';
import { executeRegistered } from './workflows/execution.js';
import { type RegisteredWorkflow, workflowId } from './workflows/registration.js';
import { WorkflowRegistry } from './workflows/registry.js';

export type { WorkflowHostRequest } from './workflow-directory.js';
/** Shared by the trusted local CLI and owner-configured stdio transport. */
export async function executeWorkflowHost(request: WorkflowHostRequest) {
  return (await performWorkflow(request)).status;
}

export type WorkflowOwner = Pick<
  WorkflowHostRequest,
  'dataDir' | 'policyPath' | 'runners' | 'runId' | 'checkTask' | 'publishEvidence' | 'workflows'
>;

/** Owner-side archive for a standalone CLI run. A registered task always needs
 * withRunArchive and its original workspace evidence grant. */
export async function withCliArchive<T>(
  owner: Pick<WorkflowOwner, 'dataDir' | 'policyPath' | 'runners'> & { runId: string },
  project: (archive: RunArchive) => T | Promise<T>,
  workflows?: readonly RegisteredWorkflow[],
): Promise<T> {
  return new WorkflowInspector().withArchive(
    { ...owner, workflows: new WorkflowRegistry(workflows) },
    (archive, { manifest }) => {
      if (manifest.task) throw new RpcFault('invalid_params');
      return project(archive);
    },
  );
}

/** Reuse executable digests only while inspecting one local workspace. Writes always hash afresh. */
export class WorkflowInspector {
  private readonly fingerprints: Fingerprints = new Map();

  /** Reopen the registered manifest without running the graph or contacting project services. */
  async withArchive<T>(
    owner: WorkflowOwner,
    project: (
      archive: RunArchive,
      context: Pick<Awaited<ReturnType<typeof openWorkflowDirectory>>, 'manifest' | 'blobs'>,
    ) => T | Promise<T>,
  ): Promise<T> {
    if (!owner.runId) throw new RpcFault('invalid_params');
    const context = await openWorkflowDirectory({ ...owner, action: 'status' }, this.fingerprints);
    try {
      const { manifest, receipts, blobs, manifestDigest } = context;
      const archive = new RunArchive(manifest.runId, receipts, blobs, manifestDigest);
      return await project(archive, { manifest, blobs });
    } finally {
      context.close();
    }
  }

  catalog(
    owner: WorkflowOwner,
    role: string,
    identity: string,
  ): Promise<ReturnType<typeof readMemoryCatalog>> {
    return this.withArchive(owner, (archive, { manifest, blobs }) => {
      if (manifest.memory?.snapshots[role] !== identity) throw new RpcFault('stale_conflict');
      return readMemoryCatalog(blobs, role, identity, archive);
    });
  }

  /** Recheck earlier evaluations on demand without publishing private round artifacts. */
  async beforeGuidance(owner: WorkflowOwner, call: number) {
    const { inspection } = await performWorkflow(
      { ...owner, action: 'status' },
      { history: true, analysis: true, fingerprints: this.fingerprints },
    );
    const history = inspection?.history;
    if (!history?.rounds || history.partial || history.rounds.length < call - 1) return;
    const winner = history.rounds
      .slice(0, call - 1)
      .reverse()
      .find(round => round.selected);
    const metric = inspection?.objective?.metric;
    return { qualified: Boolean(winner), score: metric ? winner?.metrics?.[metric] : undefined };
  }

  async read(owner: WorkflowOwner, history = false) {
    const { status, inspection } = await performWorkflow(
      { ...owner, action: 'status' },
      { history, fingerprints: this.fingerprints },
    );
    if (!inspection) throw new Error('Workflow state unavailable');
    return { status, inspection };
  }
}

export async function historicalPoint(
  owner: WorkflowOwner,
  request: ForkRequest,
): Promise<ForkPoint> {
  let point: ForkPoint | undefined;
  const { inspection } = await performWorkflow(
    { ...owner, action: 'status' },
    {
      history: true,
      fingerprints: new Map(),
      capture: {
        round: request.round,
        state: request.mode === 'state',
        record: match => {
          point = match;
        },
      },
    },
  );
  if (!point || !inspection?.history || inspection.history.partial || owner.runId !== request.runId)
    throw new RpcFault('stale_conflict', 'Verified historical round unavailable');
  return point;
}

async function executeGraph(
  manifest: WorkflowManifest,
  run: BoundRun,
  request: GraphAction,
  rounds: RoundReader,
  workflows: WorkflowRegistry | undefined,
  cancelled: boolean,
) {
  const { workflow, task, runId } = manifest;
  const { steps, source, maxIterations } = workflow;
  if (steps.kind === 'registered') {
    if (!workflows) throw new Error('Missing workflow registration');
    const definition = workflows.resolve(steps.id, steps.revision);
    const input = { runId, source, maxIterations, parameters: steps.parameters };
    return executeRegistered(definition, steps, input, run, request, cancelled);
  }
  const bound = { source, maxIterations, steps };
  const state = await executeBoundWorkflow(bound, run, request);
  const verified =
    task && !cancelled ? await verifyWorkflowDelivery(bound, state, rounds) : undefined;
  return { ...state, verified, registration: undefined, ratioMetric: undefined };
}

async function performWorkflow(request: WorkflowHostRequest, inspect?: InspectionOptions) {
  const context = await openWorkflowDirectory(request, inspect?.fingerprints);
  try {
    const { action } = request;
    const {
      dir,
      graphPath,
      readOnly,
      policy,
      runners,
      blobs,
      manifest,
      manifestDigest,
      receipts,
      checkTask,
      memory,
      guidance,
    } = context;
    const { task, workflow, runId } = manifest;
    const expose = Boolean(task?.evidence && request.publishEvidence !== false);
    const runMetadata = (terminal = false, archive?: RunArchive) => ({
      ...(policy.unisolated && {
        ...unisolatedFacts,
        notice: policy.unisolated.localCodex ? localCodexNotice : unisolatedNotice,
        scope: policy.unisolated.scope,
        expiresAt: policy.unisolated.expiresAt,
      }),
      ...(guidance ? { guidance: guidance.read(terminal) } : {}),
      ...(task ? { task: taskSummary(task, expose) } : {}),
      ...(workflow.releases ? { releases: workflow.releases } : {}),
      ...(memory
        ? {
            memory: { runId: memory.manifest.runId, roles: memory.status() },
            memoryActivity: readMemoryActivity(
              dir,
              memory.manifest,
              task?.origin?.mode === 'state' ? 'inherited' : 'selected',
              { blobs, archive: archive ?? new RunArchive(runId, receipts, blobs, manifestDigest) },
            ),
          }
        : {}),
    });
    const worker = createLocalWorker(
      createHostCompiler(blobs, runners, memory),
      policy,
      blobs,
      receipts,
      runners,
      task?.inputs,
    );
    let evidence = await worker.queryRun(runId);
    if (action === 'cancel') {
      if (!evidence.cancellation) {
        const current: { status: string } = await executeWorkflowHost({
          ...request,
          action: 'status',
        });
        if (current.status !== 'pending' && current.status !== 'waiting_approval')
          throw new RpcFault('stale_conflict', 'Run is already terminal');
      }
      await worker.cancelRun(runId);
      evidence = await worker.queryRun(runId);
    }
    const cancelled = evidence.cancellation;
    if (cancelled && action !== 'cancel' && action !== 'status')
      throw new RpcFault('stale_conflict', 'Run is fenced by cancellation');
    const stopped = (status: typeof cancelled) =>
      status && {
        runId,
        workflow: workflowId(workflow.steps),
        status,
        nextStage: undefined,
        approval: undefined,
      };
    const cancellation = stopped(cancelled);
    if (cancellation && action === 'cancel') guidance?.close();
    if (cancellation && !inspect) {
      return {
        status: { ...cancellation, executions: evidence.executions, ...runMetadata(true) },
        inspection: undefined,
      };
    }
    const saver = openCheckpoints(graphPath, readOnly);
    try {
      const port = workflowWorker(
        readOnly ? undefined : worker,
        receipts,
        blobs,
        runId,
        manifestDigest,
        memory,
        task || workflow.steps.kind === 'registered'
          ? {
              inputs: task?.inputs ?? [],
              autonomous: task?.autonomous ?? [],
              check: checkTask,
              ...(guidance ? { guidance } : {}),
            }
          : undefined,
      );
      const rounds = new RoundReader(
        runId,
        port,
        receipts,
        blobs,
        task?.inputs.find(input => input.entry)?.sha256,
        task?.seed,
      );
      const state = await executeGraph(
        manifest,
        {
          worker: port,
          blobs,
          receipts,
          checkpointer: saver,
          runId,
          manifestDigest,
          ...(memory ? { memory } : {}),
          ...(task?.seed ? { seed: task.seed } : {}),
        },
        action === 'cancel' ? { action: 'status' } : { ...request, action },
        rounds,
        request.workflows,
        Boolean(cancellation),
      );
      const { result, snapshot, history, decisionRecorded } = state;
      // A different owner may fence this run while the graph is in a pure node.
      // Use the final evidence for the client response and its idempotency receipt.
      const finalEvidence = await worker.queryRun(runId);
      const fence = stopped(finalEvidence.cancellation);
      const terminal =
        Boolean(fence) ||
        (snapshot.next.length === 0 && result.status !== 'pending' && !result.approval);
      if (terminal && !readOnly) guidance?.close();
      const verified = fence ? undefined : state.verified;
      return {
        status: {
          ...(fence ?? result),
          ...runMetadata(terminal, port.archive),
          ...(verified ? { delivery: verified.delivery } : {}),
          ...(expose && verified?.strategy ? { strategy: verified.strategy } : {}),
          executions: finalEvidence.executions,
        },
        inspection: inspect
          ? await inspectRun(
              manifest,
              receipts,
              rounds,
              snapshot,
              history,
              !fence && decisionRecorded,
              {
                ...inspect,
                expose,
                ...(!inspect.analysis && !inspect.capture && { compiled: state }),
                ...(state.registration && { registration: state.registration }),
                ...(!fence && state.ratioMetric !== undefined && { metric: state.ratioMetric }),
              },
              policy.memory,
            )
          : undefined,
      };
    } finally {
      saver.db.close();
    }
  } finally {
    context.close();
  }
}

export async function suggestWorkflow(owner: WorkflowOwner, suggestion: Suggestion) {
  const status = await executeWorkflowHost({ ...owner, action: 'status' });
  const { guidance, runId } = status;
  if (!guidance) throw new RpcFault('invalid_params', 'No suggestion recipients');
  const receipts = new ReceiptStore(join(owner.dataDir, 'receipts.sqlite'));
  try {
    const store = receipts.guidance(runId, guidance.roles);
    // A crash after the terminal checkpoint but before closing the inbox must not reopen it.
    if (guidance.closed) store.close();
    return store.send(suggestion);
  } finally {
    receipts.close();
  }
}

export type WorkflowHostStatus = Awaited<ReturnType<typeof executeWorkflowHost>>;

/** Export only artifacts published by the status result, not arbitrary CAS objects. */
type PublishedOutput = {
  name?: string;
  kind: 'candidate' | 'report' | 'result';
  ref: ArtifactPointer;
};
export function workflowOutputs(status: WorkflowHostStatus): PublishedOutput[] {
  if (status.task && (!('delivery' in status) || status.delivery?.state !== 'delivered')) return [];
  if ('outputs' in status && status.outputs) return status.outputs;
  if ('candidate' in status && status.candidate)
    return [{ kind: 'candidate', ref: status.candidate }];
  if (!('winner' in status) || !status.winner) return [];
  const outputs: PublishedOutput[] = [
    { kind: 'candidate', ref: status.winner.candidate.ref },
    { kind: 'report', ref: status.winner.evaluation.ref },
  ];
  if ('consumed' in status && status.consumed)
    outputs.push({ kind: 'result', ref: status.consumed });
  return outputs.filter(
    (item, index) => outputs.findIndex(other => other.ref.digest === item.ref.digest) === index,
  );
}
