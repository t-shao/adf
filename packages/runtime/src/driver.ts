import {
  type AdvanceResult,
  type ArtifactRef,
  type AttemptReportedSignal,
  advance,
  canonicalJson,
  computeCanonicalDigest,
  initFork,
  initRun,
  projectWaitingReasons,
  type Signal,
} from '@adf/kernel';
import {
  type BlobGetParams,
  type BlobPutParams,
  DEFAULT_MAX_FRAME_BYTES,
  type EventsParams,
  type ForkParams,
  type InitializeResult,
  type MutationResult,
  PROTOCOL_VERSION,
  type PreviewParams,
  type RpcContext,
  RpcFault,
  type RpcMethodHandler,
  type RunParams,
  type SubmitParams,
} from '@adf/protocol';
import { Compiler, type PolicyProvider } from './compiler.js';
import { PluginRegistry } from './plugins/registry.js';
import { accepted, preview, type RunSnapshot } from './preview.js';
import { eventsPage, inspectRun, spill, summarize } from './queries.js';
import { append, drain } from './run-state.js';
import { BlobStore } from './storage/blob-store.js';

type Params = Readonly<Record<string, unknown>>;
type Receipt =
  | { readonly digest: string; readonly result: MutationResult }
  | { readonly digest: string; readonly fault: RpcFault };
export interface DriverOptions {
  readonly dataDir: string;
  readonly allowReadRoots?: readonly string[];
  readonly registry?: PluginRegistry;
  readonly policy?: PolicyProvider;
}

function requiredString(params: Params, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value.length) {
    throw new RpcFault('invalid_params', `Invalid ${key}`);
  }
  return value;
}

function optionalString(params: Params, key: string): string | undefined {
  return params[key] === undefined ? undefined : requiredString(params, key);
}

function now(): { now: string } {
  return { now: new Date().toISOString() };
}

function validatePreviewParams(params: Params): void {
  switch (params.mode) {
    case 'recorded':
      requiredString(params, 'runId');
      requiredString(params, 'attemptId');
      return;
    case 'activation':
      requiredString(params, 'runId');
      requiredString(params, 'targetActivationId');
      return;
    case 'draft':
      requiredString(params, 'sourceRunId');
      requiredString(params, 'checkpointId');
      optionalString(params, 'targetNodeId');
      if (params.simulateSubmit !== undefined && typeof params.simulateSubmit !== 'boolean') {
        throw new RpcFault('invalid_params');
      }
      return;
    default:
      throw new RpcFault('invalid_params');
  }
}

function receiptScope(method: string, runId: string, params: Params): readonly string[] {
  if (method === 'run') {
    return ['rpc', 'run'];
  }
  if (method === 'fork') {
    return [
      'rpc',
      'fork',
      requiredString(params, 'sourceRunId'),
      requiredString(params, 'checkpointId'),
    ];
  }
  return ['rpc', 'run_cmd', runId, method];
}

const mutationMethods = new Set([
  'run',
  'fork',
  'submit',
  'retry_step',
  'decide_gate',
  'abort_iteration',
  'cancel',
]);

export class DriverService implements RpcMethodHandler {
  readonly blobs: BlobStore;
  readonly compiler: Compiler;
  private readonly runs = new Map<string, RunSnapshot>();
  private readonly receipts = new Map<string, Receipt>();
  // 2A memory-only single writer. 2B replaces this boundary with the durable transaction store.
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: DriverOptions) {
    this.blobs = new BlobStore(options.dataDir, options.allowReadRoots);
    this.compiler = new Compiler(
      options.registry ?? new PluginRegistry(),
      this.blobs,
      options.policy,
    );
  }

  readonly spillOversizedResponse = (serializedJson: string) =>
    this.blobs.putBytes(Buffer.from(canonicalJson(JSON.parse(serializedJson))));

  handle(method: string, params: Params, context: RpcContext): Promise<unknown> {
    // Queries may observe committed batches while the single writer awaits execution.
    if (method === 'inspect' || method === 'events' || method === 'preview') {
      return this.dispatch(method, params, context);
    }
    const task = this.tail.then(() => this.dispatch(method, params, context));
    this.tail = task.catch(() => undefined);
    return task;
  }

  private getRun(runId: string): RunSnapshot {
    const snapshot = this.runs.get(runId);
    if (!snapshot) {
      throw new RpcFault('run_not_found');
    }
    return snapshot;
  }

  private initialize(params: Params): InitializeResult {
    return {
      protocolVersion: PROTOCOL_VERSION,
      irVersion: 'wf.ir/v1',
      driverVersion: '0.1.0',
      dataDir: this.blobs.dataDir,
      maxFrameBytes: Math.min(
        Number(params.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES),
        DEFAULT_MAX_FRAME_BYTES,
      ),
      capabilities: {
        blobStaging: true,
        preview: true,
        durableExecution: false,
        controlledCompare: false,
        productionFork: false,
      },
    };
  }

  private async dispatch(method: string, params: Params, context: RpcContext): Promise<unknown> {
    if (mutationMethods.has(method)) {
      return this.mutate(method, params);
    }
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'blob.put':
        return this.blobs.put(params as BlobPutParams);
      case 'blob.get':
        if (params.inlineBase64 !== undefined && typeof params.inlineBase64 !== 'boolean') {
          throw new RpcFault('invalid_params');
        }
        return this.blobs.get(
          params as unknown as BlobGetParams,
          (digest, byteLength, base64Length) =>
            context.fits(
              { digest, byteLength, contentBase64: '' },
              context.maxFrameBytes - base64Length,
            ),
        );
      case 'inspect': {
        const result =
          params.runId === undefined
            ? { runs: [...this.runs.values()].map(snapshot => summarize(snapshot.facts)) }
            : inspectRun(this.getRun(requiredString(params, 'runId')).facts);
        return context.fits(result) ? result : spill(this.blobs, result);
      }
      case 'events':
        return eventsPage(
          this.blobs,
          this.getRun(requiredString(params, 'runId')),
          params as unknown as EventsParams,
          context,
        );
      case 'preview': {
        validatePreviewParams(params);
        const result = preview(
          this.compiler,
          id => this.getRun(id),
          params as unknown as PreviewParams,
        );
        return context.fits(result) ? result : spill(this.blobs, result);
      }
      case 'compare':
        throw new RpcFault('capability_not_supported');
      case 'recheck_recovery':
        requiredString(params, 'idempotencyKey');
        throw new RpcFault('capability_not_supported');
      default:
        throw new RpcFault('method_not_found');
    }
  }

  private async mutate(method: string, params: Params): Promise<MutationResult> {
    const idempotencyKey = requiredString(params, 'idempotencyKey');
    if (method === 'fork') {
      if (
        params.runMode !== undefined &&
        params.runMode !== 'production' &&
        params.runMode !== 'debug'
      ) {
        throw new RpcFault('invalid_params', 'invalid_fork_run_mode', {
          code: 'invalid_fork_run_mode',
        });
      }
      if (params.runMode === 'production') {
        throw new RpcFault('production_fork_not_supported');
      }
    }
    const runId = requiredString(params, method === 'fork' ? 'newRunId' : 'runId');
    const key = canonicalJson([receiptScope(method, runId, params), idempotencyKey]);
    const digest = computeCanonicalDigest(params);
    const receipt = this.receipts.get(key);
    if (receipt) {
      if (receipt.digest !== digest) {
        throw new RpcFault('idempotency_conflict');
      }
      if ('fault' in receipt) {
        throw receipt.fault.clone();
      }
      return structuredClone(receipt.result);
    }
    let snapshot: RunSnapshot;
    try {
      snapshot =
        method === 'run' || method === 'fork'
          ? await this.create(method, runId, params)
          : await this.flow(method, this.getRun(runId), params);
    } catch (error) {
      if (
        error instanceof RpcFault &&
        [-32012, -32013, -32020, -32022].includes(error.rpcError.code)
      ) {
        this.receipts.set(key, { digest, fault: error.clone() });
      }
      throw error;
    }
    const result: MutationResult = {
      accepted: true,
      runId,
      headEventSeq: snapshot.facts.eventSeq,
      status: snapshot.facts.status,
      waitingReasons: projectWaitingReasons(snapshot.facts),
    };
    // The final receipt is recorded after all committed batches have drained.
    this.receipts.set(key, { digest, result: structuredClone(result) });
    return structuredClone(result);
  }

  private async create(method: string, runId: string, params: Params): Promise<RunSnapshot> {
    if (this.runs.has(runId)) {
      throw new RpcFault('run_id_conflict');
    }
    const experiment = optionalString(params, 'experimentSpecDigest');
    if (experiment !== undefined) {
      this.blobs.read(experiment);
    }
    let result: AdvanceResult;
    if (method === 'run') {
      const input = params as unknown as RunParams;
      this.compiler.validateBundle(input.bundle);
      result = initRun(input, now());
      accepted(result);
      for (const ref of Object.values(input.entryArtifacts)) {
        try {
          this.compiler.verifyArtifact(ref);
        } catch (error) {
          if (error instanceof RpcFault && error.rpcError.code === -32004) {
            throw error;
          }
          throw new RpcFault('validation_failed', 'Entry artifact is not readable', {
            diagnostics: [String(error)],
          });
        }
      }
    } else {
      const input = params as unknown as ForkParams;
      const source = this.getRun(requiredString(params, 'sourceRunId'));
      this.compiler.validateBundle(input.draftBundle);
      const fork = initFork(
        {
          newRunId: runId,
          sourceEvents: source.events,
          checkpointId: requiredString(params, 'checkpointId'),
          draftBundle: input.draftBundle,
          runMode: 'debug',
          ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
        },
        now(),
      );
      if (!fork.outcome.accepted) {
        throw new RpcFault('fork_rejected', fork.outcome.message, {
          diagnostics: 'diagnostics' in fork ? fork.diagnostics : [],
        });
      }
      result = fork;
    }
    return this.publishAndDrain(append(null, result), result.intents);
  }

  private signal(method: string, params: Params): Signal {
    const actorId = requiredString(params, 'actorId');
    const reason = optionalString(params, 'reason');
    const base = {
      id: requiredString(params, 'idempotencyKey'),
      actorId,
      ...(reason === undefined ? {} : { reason }),
    };
    const feedbackRef = params.feedbackRef as ArtifactRef | undefined;
    const feedback = feedbackRef === undefined ? {} : { feedbackRef };
    if (method === 'decide_gate') {
      if (params.outcome !== 'pass' && params.outcome !== 'reject') {
        throw new RpcFault('invalid_params');
      }
      return {
        ...base,
        ...feedback,
        kind: 'DecisionRecorded',
        decisionId: requiredString(params, 'decisionId'),
        gateInstanceId: requiredString(params, 'gateInstanceId'),
        bindingDigest: requiredString(params, 'bindingDigest'),
        outcome: params.outcome,
      };
    }
    const flow = { ...base, kind: 'FlowRequested' as const };
    switch (method) {
      case 'submit':
        return {
          ...flow,
          action: 'submit',
          targetActivationId: requiredString(params, 'targetActivationId'),
        };
      case 'retry_step':
        return {
          ...flow,
          action: 'retry_step',
          targetActivationId: requiredString(params, 'targetActivationId'),
          failedAttemptId: requiredString(params, 'failedAttemptId'),
        };
      case 'abort_iteration':
        return {
          ...flow,
          ...feedback,
          action: 'abort_iteration',
          expectedIterationFrameId: requiredString(params, 'expectedIterationFrameId'),
        };
      case 'cancel':
        return { ...flow, action: 'cancel' };
      default:
        throw new RpcFault('method_not_found');
    }
  }

  private async flow(method: string, before: RunSnapshot, params: Params): Promise<RunSnapshot> {
    const signal = this.signal(method, params);
    if (
      signal.kind === 'FlowRequested' &&
      signal.action === 'submit' &&
      params.expectedEnvelopeDigest !== undefined
    ) {
      const activation = Object.hasOwn(before.facts.activations, signal.targetActivationId)
        ? before.facts.activations[signal.targetActivationId]
        : undefined;
      if (
        (activation && activation.nodeKind !== 'exec') ||
        typeof params.expectedEnvelopeDigest !== 'string'
      ) {
        throw new RpcFault('invalid_params');
      }
    }
    const result = advance(before.facts, signal, now());
    accepted(result);
    if ('feedbackRef' in signal && signal.feedbackRef) {
      this.compiler.verifyArtifact(signal.feedbackRef);
    }
    if (method === 'submit' && params.expectedEnvelopeDigest !== undefined) {
      return this.confirmSubmit(before, result, params as unknown as SubmitParams);
    }
    return this.publishAndDrain(append(before, result), result.intents);
  }

  private publishAndDrain(
    snapshot: RunSnapshot,
    intents: AdvanceResult['intents'],
  ): Promise<RunSnapshot> {
    this.runs.set(snapshot.facts.runId, snapshot);
    return drain(this.compiler, this.blobs, snapshot, intents, committed => {
      this.runs.set(committed.facts.runId, committed);
    });
  }

  private async confirmSubmit(
    before: RunSnapshot,
    submitted: AdvanceResult,
    params: SubmitParams,
  ): Promise<RunSnapshot> {
    const simulated = append(before, submitted);
    const intent = submitted.intents.find(intent => intent.kind === 'compile');
    if (!intent) {
      throw new RpcFault('stale_conflict');
    }
    let envelope: ReturnType<Compiler['compile']>;
    try {
      envelope = this.compiler.compile(simulated.facts, intent);
    } catch {
      throw new RpcFault('stale_conflict', 'Compile inputs changed', {
        kernelCode: 'envelope_digest_mismatch',
      });
    }
    if (envelope.envelopeDigest !== params.expectedEnvelopeDigest) {
      throw new RpcFault('stale_conflict', 'Envelope digest mismatch', {
        kernelCode: 'envelope_digest_mismatch',
      });
    }
    const compiledSignal: AttemptReportedSignal = {
      id: intent.id,
      kind: 'AttemptReported',
      state: 'compiled',
      attemptId: intent.attemptId,
      compiledContext: envelope,
    };
    const compiled = advance(simulated.facts, compiledSignal, now());
    return this.publishAndDrain(append(simulated, compiled), compiled.intents);
  }
}
