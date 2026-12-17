import {
  type ActionIntent,
  type AdvanceResult,
  type ArtifactRef,
  type AttemptReportedSignal,
  advance,
  canonicalJson,
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
  type GraphDef,
  initFork,
  initRun,
  normalizeJsonValue,
  projectWaitingReasons,
  type Signal,
  type WorkflowBundle,
} from '@adf/kernel';
import type { PluginExecuteResult } from '@adf/plugin-sdk';
import {
  type BlobGetParams,
  type BlobPutParams,
  type CompareParams,
  DEFAULT_MAX_FRAME_BYTES,
  type ERROR_CODES,
  type EventsParams,
  type ForkParams,
  type InitializeResult,
  type MutationResult,
  PROTOCOL_VERSION,
  type PreviewParams,
  type RpcContext,
  type RpcError,
  RpcFault,
  type RpcMethodHandler,
  type RunParams,
  type SubmitParams,
} from '@adf/protocol';
import { compareRuns, readExperiment } from './compare.js';
import { Compiler, type PolicyProvider } from './compiler.js';
import { requireAgyDebugCredentials } from './execution/agy-toolchain.js';
import { requireCodexDebugCredentials } from './execution/codex-toolchain.js';
import { ExternalExecution, type ExternalOutcome, type StartIntent } from './execution/external.js';
import { configureUnisolated } from './execution/isolation.js';
import { requiresConfirmedSubmit } from './execution/trusted-executables.js';
import {
  blockParallelRouterAdmission,
  isParallelRouterRequest,
  validateParallelRouterBundle,
} from './langgraph-parallel-admission.js';
import { bridgeParentFor, parallelOwned } from './parallel-cohort.js';
import { PluginRegistry } from './plugins/registry.js';
import {
  type AdapterDebugCredentials,
  assertTrustedOnlyBundle,
  type DebugCredentials,
  normalizeDebugCredentials,
  type TrustedOnlyPolicy,
  type UnisolatedDeployment,
} from './policy.js';
import { accepted, preview, type RunSnapshot } from './preview.js';
import { eventsPage, inspectRun, spill, summarize } from './queries.js';
import { append, reportIntent, validateOutputs } from './run-state.js';
import { BlobStore } from './storage/blob-store.js';
import { OwnerLock, pinDeployment } from './storage/owner-lock.js';
import { prepareBlobPins } from './storage/pins.js';
import { RuntimeAssets } from './storage/runtime-assets.js';
import { type Receipt, SqliteStore } from './storage/sqlite-store.js';

/** Deployment label recorded per data directory and reported to clients. */
export function deploymentName(options: {
  readonly unisolated?: unknown;
  readonly trustedOnly?: unknown;
}): 'unisolated' | 'trusted-only' | 'standard' {
  if (options.unisolated !== undefined) return 'unisolated';
  if (options.trustedOnly !== undefined) return 'trusted-only';
  return 'standard';
}

type Params = Readonly<Record<string, unknown>>;
type AutoGroup = {
  readonly requestId: string;
  readonly bundle: unknown;
  readonly parameters: Params;
};
type CommandReceipt = Omit<Receipt, 'response' | 'kind'>;
export interface DriverOptions {
  readonly dataDir: string;
  readonly owner?: OwnerLock;
  readonly allowReadRoots?: readonly string[];
  readonly registry?: PluginRegistry;
  readonly policy?: PolicyProvider;
  readonly trustedOnly?: TrustedOnlyPolicy;
  /** Owner-signed execution without OS isolation; never selected automatically. */
  readonly unisolated?: UnisolatedDeployment;
  readonly repositories?: Readonly<Record<string, string>>;
  readonly stopGraceMs?: number;
  readonly debugCredentials?: DebugCredentials;
  readonly trustedAgyExecutables?: readonly string[];
  readonly trustedCodexExecutables?: readonly string[];
  readonly allowSystemCodex?: boolean;
  /** Opt-in for supported new runs; existing runs always use their recorded backend. */
  readonly langGraphOrchestration?: boolean;
  /** Embedded two-router proof only; never enabled by the standard CLI. */
  readonly parallelRouterBridge?: boolean;
  readonly parallelRouterAutomatic?: boolean;
  /** Experimental embedded awaiting overlap for the stock, effect-free router only. */
  readonly parallelRouterOverlap?: boolean;
  readonly langGraphAttributedEvaluation?: boolean;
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
      if (params.targetGraphPath !== undefined) {
        if (
          !Array.isArray(params.targetGraphPath) ||
          !params.targetGraphPath.every(
            step =>
              step !== null &&
              typeof step === 'object' &&
              !Array.isArray(step) &&
              typeof (step as { nodeId?: unknown }).nodeId === 'string' &&
              (step as { nodeId: string }).nodeId.length > 0 &&
              ((step as { slot?: unknown }).slot === 'call' ||
                (step as { slot?: unknown }).slot === 'loop_body'),
          )
        ) {
          throw new RpcFault('invalid_params');
        }
      }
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
  private readonly runs: Map<string, RunSnapshot>;
  private readonly store: SqliteStore;
  private readonly owner: OwnerLock;
  private readonly assets: RuntimeAssets;
  private readonly policy: PolicyProvider | undefined;
  private readonly trustedOnly: TrustedOnlyPolicy | undefined;
  private readonly unisolated: UnisolatedDeployment | undefined;
  /** Deployment recorded for this data directory; compared before evidence is produced. */
  readonly deployment: 'standard' | 'trusted-only' | 'unisolated';
  private readonly external: ExternalExecution;
  private readonly debugCredentials: AdapterDebugCredentials;
  private readonly langGraphOrchestration: boolean;
  private readonly langGraphAttributedEvaluation: boolean;
  private readonly parallelRouterBridge: boolean;
  private readonly parallelRouterAutomatic: boolean;
  private readonly parallelRouterOverlap: boolean;
  private overlapRequests = 0;
  private recovering = false;
  private readonly liveBridgeStarts = new Set<string>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly ownsLock: boolean;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: DriverOptions) {
    const owner = options.owner ?? OwnerLock.tryAcquire(options.dataDir);
    if (!owner) {
      throw new RpcFault('driver_busy');
    }
    this.owner = owner;
    this.trustedOnly = options.trustedOnly;
    this.unisolated = options.unisolated;
    this.deployment = deploymentName(options);
    this.ownsLock = options.owner === undefined;
    this.langGraphOrchestration = options.langGraphOrchestration ?? false;
    this.langGraphAttributedEvaluation =
      options.langGraphAttributedEvaluation === true && options.unisolated === undefined;
    this.parallelRouterBridge =
      options.parallelRouterBridge === true && options.registry === undefined;
    this.parallelRouterAutomatic =
      this.parallelRouterBridge &&
      this.langGraphOrchestration &&
      options.parallelRouterAutomatic === true;
    this.parallelRouterOverlap =
      this.langGraphOrchestration &&
      this.parallelRouterBridge &&
      options.parallelRouterOverlap === true;
    try {
      // One data directory holds one deployment, so isolated and unisolated
      // history can never be compared or reported together.
      pinDeployment(owner.dataDir, this.deployment);
      this.blobs = new BlobStore(owner.dataDir, options.allowReadRoots);
      this.store = new SqliteStore(owner);
      try {
        this.runs = this.store.loadRuns();
        for (const { facts } of this.runs.values()) {
          const backend = facts.baseline.orchestration;
          if (backend !== undefined && backend !== 'langgraph-v1') {
            throw new RpcFault('validation_failed', 'Unknown persisted orchestration backend');
          }
        }
        if (this.trustedOnly) {
          // Check all unfinished runs before recovering or opening the owner socket.
          const pendingRuns = new Set(this.store.pendingIntents().map(({ runId }) => runId));
          for (const [runId, snapshot] of this.runs) {
            if (snapshot.facts.status === 'running' || pendingRuns.has(runId)) {
              this.validateDeployment(snapshot.facts.bundle);
            }
          }
        }
      } catch (error) {
        this.store.close();
        throw error;
      }
    } catch (error) {
      if (this.ownsLock) {
        owner.release();
      }
      throw error;
    }
    this.policy = options.policy;
    try {
      this.assets = new RuntimeAssets(owner.dataDir, this.store, options.repositories);
    } catch (error) {
      this.store.close();
      if (this.ownsLock) {
        owner.release();
      }
      throw error;
    }
    // The deployment is fixed before any preview can freeze isolation facts; a
    // validated consent record is the only way to reach the unisolated backend.
    configureUnisolated(options.unisolated);
    this.compiler = new Compiler(
      options.registry ?? new PluginRegistry(),
      this.blobs,
      options.policy,
      ref => {
        this.assets.pin(ref);
      },
      options.trustedCodexExecutables,
      options.allowSystemCodex,
      options.trustedAgyExecutables,
      options.allowReadRoots,
    );
    const debugCredentials = normalizeDebugCredentials(options.debugCredentials);
    this.debugCredentials = debugCredentials;
    this.external = new ExternalExecution(
      this.store,
      this.compiler,
      this.blobs,
      this.assets,
      options.stopGraceMs ?? 5000,
      debugCredentials,
    );
  }

  close(): void {
    if (this.jobs.size > 0) {
      throw new Error('Wait for execution jobs before closing the driver');
    }
    this.store.close();
    if (this.ownsLock) {
      this.owner.release();
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.jobs.size > 0) {
      await Promise.allSettled([...this.jobs]);
    }
  }

  private schedule(task: () => Promise<void>): void {
    const job = Promise.resolve()
      .then(task)
      .catch(error => {
        process.stderr.write(`Execution dispatch failed: ${String(error)}\n`);
      });
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job));
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.tail.then(operation);
    this.tail = task.catch(() => undefined);
    return task;
  }

  private validateDeployment(bundle: WorkflowBundle): void {
    if (this.trustedOnly) assertTrustedOnlyBundle(this.trustedOnly, bundle);
  }

  async recover(): Promise<void> {
    if (this.recovering || this.overlapRequests > 0) {
      throw new RpcFault('driver_busy', 'Recovery cannot run alongside live bridge execution');
    }
    this.recovering = true;
    try {
      await this.recoverOwner();
    } finally {
      this.recovering = false;
    }
  }

  private async recoverOwner(): Promise<void> {
    for (const { runId, intent } of this.store.pendingIntents()) {
      if (intent.kind === 'start' && this.liveBridgeStarts.has(runId)) continue;
      const snapshot = this.getRun(runId);
      if (
        intent.kind === 'start' &&
        snapshot.facts.attempts[intent.attemptId]?.status === 'running' &&
        intent.envelope.plugin.id === 'builtin:router'
      ) {
        this.store.resetRouter(runId, intent.attemptId);
        await this.drain(snapshot, [intent]);
      } else if (
        intent.kind === 'compile' &&
        snapshot.facts.attempts[intent.attemptId]?.status === 'pending_compile'
      ) {
        await this.drain(snapshot, [intent]);
      } else if (
        intent.kind === 'stop' &&
        snapshot.facts.attempts[intent.attemptId]?.status === 'stopping' &&
        this.store.executionKind(runId, intent.attemptId) === 'in_process'
      ) {
        await this.drain(snapshot, [intent]);
      } else if (
        (intent.kind === 'start' || intent.kind === 'stop') &&
        this.store.executionKind(runId, intent.attemptId) === 'process_group'
      ) {
        const row = this.store.execution(runId, intent.attemptId)!;
        if (row.phase === 'needs_recovery') {
          // Ambiguous executions require an explicit new proof request.
          continue;
        }
        const status = snapshot.facts.attempts[intent.attemptId]?.status;
        if (intent.kind === 'stop' && status === 'stopping') {
          this.schedule(() => this.stopExternal(runId, intent));
        } else if (intent.kind === 'start' && status === 'running') {
          this.schedule(() => this.recoverExternal(runId, intent));
        } else if (status !== 'stopping') {
          this.store.finishOutbox(runId, intent.id, snapshot.facts.eventSeq);
        }
      } else {
        this.store.finishOutbox(runId, intent.id, snapshot.facts.eventSeq);
      }
    }
    if (this.parallelRouterAutomatic) {
      for (const snapshot of [...this.runs.values()]) {
        if (
          snapshot.events[0]?.kind !== 'RunInitializedLangGraphBridgeV1' ||
          snapshot.facts.status !== 'running' ||
          bridgeParentFor(snapshot.facts.runId)
        )
          continue;
        const descriptor = snapshot.facts.baseline.parameters.autoGroup as
          | Partial<AutoGroup>
          | undefined;
        if (descriptor === undefined) continue;
        if (
          typeof descriptor?.requestId !== 'string' ||
          this.parallelParentId(descriptor.requestId) !== snapshot.facts.runId ||
          !descriptor.parameters ||
          typeof descriptor.parameters !== 'object'
        ) {
          throw new Error('Invalid persisted automatic bridge descriptor');
        }
        await this.runParallelRouterGroup(
          descriptor.requestId,
          descriptor.bundle,
          descriptor.parameters,
        );
      }
    }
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

  private parallelParentId(requestId: string): string {
    return parallelOwned + computeCanonicalDigest(['parent', requestId]);
  }

  /** Claim stock builtin starts under the writer, then await outside that writer. */
  runOverlappingParallelRouterGroup(
    requestId: string,
    input: unknown,
    parameters: Params,
  ): Promise<{ parentRunId: string; status: string }> {
    if (!this.parallelRouterOverlap) {
      return Promise.reject(
        new RpcFault('validation_failed', 'Parallel router overlap is disabled'),
      );
    }
    if (this.recovering) {
      return Promise.reject(
        new RpcFault('driver_busy', 'Bridge execution cannot start during owner recovery'),
      );
    }
    const capturedInput = normalizeJsonValue(input);
    const capturedParameters = normalizeJsonValue(parameters);
    this.overlapRequests++;
    const task = this.overlapBridgeGroup(requestId, capturedInput, capturedParameters).finally(
      () => {
        this.overlapRequests--;
      },
    );
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.jobs.add(settled);
    void settled.then(() => this.jobs.delete(settled));
    return task;
  }

  private async overlapBridgeGroup(
    requestId: string,
    input: unknown,
    parameters: Params,
  ): Promise<{ parentRunId: string; status: string }> {
    const staged = await this.stepParallelRouterGroup('stage', requestId, input, parameters, false);
    if (staged.status !== 'staged') return staged;
    const claimed: { snapshot: RunSnapshot; intent: StartIntent }[] = [];
    try {
      await this.serialized(async () => {
        for (const { runId, intent } of this.store.pendingIntents()) {
          if (
            bridgeParentFor(runId) !== staged.parentRunId ||
            intent.kind !== 'start' ||
            intent.envelope.plugin.id !== 'builtin:router' ||
            intent.envelope.plugin.version !== 1 ||
            this.liveBridgeStarts.has(runId)
          )
            continue;
          const snapshot = this.getRun(runId);
          if (this.store.claimStart(snapshot, intent)) {
            claimed.push({ snapshot, intent });
            this.liveBridgeStarts.add(runId);
          }
        }
      });
      await Promise.allSettled(
        claimed.map(async ({ snapshot, intent }) => {
          if (!this.store.canExecuteClaimedBridgeStart(snapshot, intent)) return;
          const signal = await reportIntent(this.compiler, this.blobs, snapshot.facts, intent);
          if (!signal) throw new Error('Stock router start did not return a report');
          await this.serialized(async () => {
            const latest = this.getRun(snapshot.facts.runId);
            if (!this.store.canExecuteClaimedBridgeStart(latest, intent)) return;
            const committed = await this.commitReport(latest, intent, signal);
            await this.drain(committed.snapshot, committed.intents);
          });
        }),
      ).then(results => {
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      });
    } finally {
      for (const { snapshot } of claimed) this.liveBridgeStarts.delete(snapshot.facts.runId);
    }
    for (let step = 0; step < 4; step++) {
      const result = await this.stepParallelRouterGroup(
        'advance',
        requestId,
        input,
        parameters,
        false,
      );
      if (result.status !== 'running') return result;
    }
    throw new Error('Overlapping router group did not reach a bounded stop');
  }

  /** Drive the bounded native frontier without asking the caller to advance each step. */
  async runParallelRouterGroup(
    requestId: string,
    input: unknown,
    parameters: Params,
  ): Promise<{ parentRunId: string; status: string }> {
    if (!this.parallelRouterAutomatic) {
      throw new RpcFault('validation_failed', 'Automatic parallel router progression is disabled');
    }
    const descriptor = normalizeJsonValue({ requestId, bundle: input, parameters });
    if (Buffer.byteLength(canonicalJson(descriptor)) > 32 * 1024) {
      throw new RpcFault(
        'validation_failed',
        'Automatic parallel router descriptor exceeds 32 KiB',
      );
    }
    for (let step = 0; step < 4; step++) {
      const result = await this.stepParallelRouterGroup(
        'advance',
        requestId,
        descriptor.bundle,
        descriptor.parameters,
        true,
      );
      if (result.status !== 'running') return result;
    }
    throw new Error('Parallel router group did not reach a bounded stop');
  }

  advanceParallelRouterGroup(
    operation: 'advance' | 'cancel' | 'stage',
    requestId: string,
    input: unknown,
    parameters: Params,
  ): Promise<{ parentRunId: string; status: string }> {
    return this.stepParallelRouterGroup(operation, requestId, input, parameters, false);
  }

  /** Run at most one native-selected child, or release the existing parent gate. */
  private stepParallelRouterGroup(
    operation: 'advance' | 'cancel' | 'stage',
    requestId: string,
    input: unknown,
    parameters: Params,
    automatic: boolean,
  ): Promise<{ parentRunId: string; status: string }> {
    if (!this.parallelRouterBridge || !this.langGraphOrchestration)
      return Promise.reject(
        new RpcFault('validation_failed', 'Parallel router bridge is disabled'),
      );
    if (operation !== 'advance' && operation !== 'cancel' && operation !== 'stage')
      return Promise.reject(new RpcFault('invalid_params', 'Invalid parallel bridge operation'));
    if (!requestId || requestId.length > 128)
      return Promise.reject(new RpcFault('invalid_params', 'Invalid group request ID'));
    const capturedInput = normalizeJsonValue(input);
    const capturedParameters = normalizeJsonValue(parameters);
    return this.serialized(async () => {
      const { manifest, children } = validateParallelRouterBundle(capturedInput, bundle =>
        this.compiler.validateBundle(bundle),
      );
      const parentRunId = this.parallelParentId(requestId);
      const prefix = `${parentRunId}:`;
      const root: GraphDef = {
        id: 'parallel-router-checkpoint',
        version: 1,
        inputs: {},
        outcomes: { done: { outputs: {} } },
        entryNodeId: 'barrier',
        nodes: { barrier: { kind: 'gate', inputs: {}, outcomes: ['pass'] } },
        edges: [
          {
            id: 'join',
            from: 'barrier',
            outcome: 'pass',
            to: { kind: 'graph_outcome', outcome: 'done' },
          },
        ],
      };
      const rootDigest = computeGraphDigest(root);
      const content = {
        irVersion: 'wf.ir/v1' as const,
        entry: rootDigest,
        graphs: { [rootDigest]: root },
      };
      const parentBundle = { ...content, bundleDigest: computeBundleDigest(content) };
      const groupDigest = computeCanonicalDigest([manifest.bundleDigest, capturedParameters]);
      const previouslyAutomatic =
        this.runs.get(parentRunId)?.facts.baseline.parameters.autoGroup !== undefined;
      const autoGroup: AutoGroup | undefined =
        automatic || previouslyAutomatic
          ? { requestId, bundle: capturedInput, parameters: capturedParameters }
          : undefined;
      await this.mutate(
        'run',
        {
          runId: parentRunId,
          idempotencyKey: `${prefix}init`,
          bundle: parentBundle,
          parameters: { groupDigest, ...(autoGroup === undefined ? {} : { autoGroup }) },
          entryArtifacts: {},
          runMode: 'production',
        },
        true,
      );
      const parent = this.getRun(parentRunId);
      if (parent.events[0]?.kind !== 'RunInitializedLangGraphBridgeV1')
        throw new RpcFault('validation_failed', 'Reserved parent ID was preclaimed');
      const assertChildOwned = (snapshot: RunSnapshot, slot: 0 | 1): void => {
        if (
          snapshot.events[0]?.kind !== 'RunInitializedLangGraphBridgeV1' ||
          snapshot.facts.baseline.bundleDigest !== children[slot].bundleDigest ||
          computeCanonicalDigest(snapshot.facts.baseline.parameters) !==
            computeCanonicalDigest(capturedParameters)
        ) {
          throw new RpcFault('validation_failed', 'Reserved child ID was preclaimed');
        }
      };
      if (parent.facts.baseline.parameters.groupDigest !== groupDigest)
        throw new RpcFault('idempotency_conflict', 'Parallel group declaration changed');
      if (parent.facts.status !== 'running') return { parentRunId, status: parent.facts.status };
      const head = parent.facts.eventSeq;
      const groupId = manifest.groupId;
      await this.store.openParallelCohort(
        {
          runId: parentRunId,
          groupId,
          workflowDigest: parentBundle.bundleDigest,
          inputDigests: [
            computeCanonicalDigest([groupDigest, 0]),
            computeCanonicalDigest([groupDigest, 1]),
          ],
        },
        head,
      );
      const frontier = await this.store.parallelFrontier(parentRunId, groupId);
      const committedEffects = new Map(
        this.store
          .parallelEvidence(parentRunId, groupId)
          .effects.map(effect => [effect.id, canonicalJson(effect)]),
      );
      if (
        frontier.effects.some(effect => committedEffects.get(effect.id) !== canonicalJson(effect))
      )
        throw new Error('Parallel frontier has no matching committed effect witness');
      if (operation === 'cancel' || frontier.cancelled) {
        if (!frontier.cancelled)
          await this.store.appendParallelFact(
            parentRunId,
            groupId,
            head,
            frontier.ordinal,
            `${prefix}cancel`,
            { kind: 'cancel' },
          );
        for (const slot of [0, 1] as const) {
          const runId = `${prefix}child:${slot}`;
          const child = this.runs.get(runId);
          if (child?.facts.status === 'running') {
            assertChildOwned(child, slot);
            await this.mutate(
              'cancel',
              {
                runId,
                idempotencyKey: `${prefix}cancel-child:${slot}`,
                actorId: 'parallel-bridge',
              },
              true,
            );
          }
        }
        const cancellation = await this.mutate(
          'cancel',
          {
            runId: parentRunId,
            idempotencyKey: `${prefix}cancel-parent`,
            actorId: 'parallel-bridge',
          },
          true,
        );
        return { parentRunId, status: cancellation.status };
      }
      const admit = async (
        branch: Extract<(typeof frontier.effects)[number], { kind: 'branch' }>,
        hold: boolean,
      ): Promise<RunSnapshot> => {
        const childRunId = `${prefix}child:${branch.branch}`;
        await this.mutate(
          'run',
          {
            runId: childRunId,
            idempotencyKey: `${prefix}execute:${branch.id}`,
            bundle: children[branch.branch],
            parameters: capturedParameters,
            entryArtifacts: {},
            runMode: 'production',
          },
          true,
          hold,
        );
        const child = this.getRun(childRunId);
        assertChildOwned(child, branch.branch);
        return child;
      };

      if (operation === 'stage') {
        for (const effect of frontier.effects) {
          if (effect.kind === 'branch') await admit(effect, true);
        }
        return { parentRunId, status: 'staged' };
      }

      const join = frontier.effects.find(effect => effect.kind === 'join');
      if (join) {
        const gate = Object.values(parent.facts.activations).find(
          activation => activation.gate?.status === 'open',
        )?.gate;
        if (!gate) throw new Error('Parallel bridge parent gate is missing');
        const joined = await this.mutate(
          'decide_gate',
          {
            runId: parentRunId,
            idempotencyKey: `${prefix}join`,
            actorId: 'parallel-bridge',
            decisionId: join.id,
            gateInstanceId: gate.gateInstanceId,
            bindingDigest: gate.bindingDigest,
            outcome: 'pass',
          },
          true,
        );
        return { parentRunId, status: joined.status };
      }
      const branch = frontier.effects.find(effect => effect.kind === 'branch');
      if (branch) {
        let child = await admit(branch, false);
        if (child.facts.status === 'running') {
          const pending = this.store
            .pendingIntents()
            .filter(({ runId }) => runId === child.facts.runId)
            .map(({ intent }) => intent);
          child = await this.drain(child, pending);
        }
        if (child.facts.status === 'running')
          return { parentRunId, status: 'waiting_for_recovery' };
        const complete =
          child.facts.status === 'completed' && child.facts.completedOutcome === 'done';
        await this.store.appendParallelFact(
          parentRunId,
          groupId,
          head,
          frontier.ordinal,
          branch.id,
          {
            kind: 'result',
            branch: branch.branch,
            attempt: branch.attempt,
            inputDigest: branch.inputDigest,
            outputDigest: complete ? computeCanonicalDigest(child.events) : null,
          },
        );
      }
      return { parentRunId, status: branch ? 'running' : 'blocked' };
    });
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
      ...(this.unisolated !== undefined
        ? { deployment: 'unisolated' as const }
        : this.trustedOnly
          ? { deployment: 'trusted-only' as const }
          : {}),
      maxFrameBytes: Math.min(
        Number(params.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES),
        DEFAULT_MAX_FRAME_BYTES,
      ),
      capabilities: {
        blobStaging: true,
        preview: true,
        durableExecution: true,
        controlledCompare: true,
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
        if (params.runId === undefined) {
          const result = {
            runs: [...this.runs.values()].map(snapshot => summarize(snapshot.facts)),
          };
          return context.fits(result) ? result : spill(this.blobs, result);
        }
        const runId = requiredString(params, 'runId');
        const experimentSpecDigest = this.store.experimentDigest(runId);
        const result = {
          ...inspectRun(this.getRun(runId).facts),
          executionsSummary: this.store.executionSummary(runId),
          ...(experimentSpecDigest === undefined ? {} : { experimentSpecDigest }),
        };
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
        const input = params as unknown as PreviewParams;
        if (
          input.mode === 'draft' &&
          this.getRun(input.sourceRunId).facts.baseline.orchestration === 'langgraph-v1'
        ) {
          throw new RpcFault('fork_rejected', 'LangGraph v1 historical forks are not migrated');
        }
        if (this.trustedOnly) {
          if (input.mode === 'draft') {
            this.compiler.validateBundle(input.draftBundle);
            this.validateDeployment(input.draftBundle);
            this.validateDeployment(this.getRun(input.sourceRunId).facts.bundle);
          } else if (input.mode === 'activation') {
            this.validateDeployment(this.getRun(input.runId).facts.bundle);
          }
        }
        const result = preview(
          this.compiler,
          id => this.getRun(id),
          params as unknown as PreviewParams,
        );
        return context.fits(result) ? result : spill(this.blobs, result);
      }
      case 'compare': {
        for (const key of ['experimentSpecDigest', 'baselineRunId', 'proposedRunId']) {
          requiredString(params, key);
        }
        return compareRuns(
          params as unknown as CompareParams,
          this.blobs,
          id => this.getRun(id),
          id => this.store.experimentDigest(id),
          this.deployment,
        );
      }
      case 'recheck_recovery':
        return this.recheck(params);
      default:
        throw new RpcFault('method_not_found');
    }
  }

  private async mutate(
    method: string,
    params: Params,
    bridge = false,
    holdBridgeStarts = false,
  ): Promise<MutationResult> {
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
    if (!bridge && (runId.startsWith(parallelOwned) || idempotencyKey.startsWith(parallelOwned))) {
      throw new RpcFault('validation_failed', 'Parallel bridge owns this run or receipt scope');
    }
    const scope = receiptScope(method, runId, params);
    const digest = computeCanonicalDigest(params);
    const command = { scope, key: idempotencyKey, method, digest };
    const receipt = this.store.receipt(scope, idempotencyKey);
    if (receipt) {
      if (receipt.digest !== digest) {
        throw new RpcFault('idempotency_conflict');
      }
      if (receipt.kind === 'business_error') {
        const fault = receipt.response as RpcError;
        throw new RpcFault(fault.data.code as keyof typeof ERROR_CODES, fault.message, fault.data);
      }
      return structuredClone(receipt.response as MutationResult);
    }
    let snapshot: RunSnapshot;
    try {
      snapshot =
        method === 'run' || method === 'fork'
          ? await this.create(method, runId, params, command, bridge, holdBridgeStarts)
          : await this.flow(method, this.getRun(runId), params, command);
    } catch (error) {
      if (
        error instanceof RpcFault &&
        [-32012, -32013, -32020, -32022, -32040].includes(error.rpcError.code)
      ) {
        if (!this.store.receipt(scope, idempotencyKey)) {
          this.store.recordReceipt({
            ...command,
            kind: 'business_error',
            response: error.rpcError,
          });
        }
      }
      throw error;
    }
    const result = this.mutationResult(snapshot);
    this.store.replaceResult({ ...command, kind: 'result', response: result });
    return structuredClone(result);
  }

  private async create(
    method: string,
    runId: string,
    params: Params,
    command: CommandReceipt,
    bridge: boolean,
    holdBridgeStarts: boolean,
  ): Promise<RunSnapshot> {
    if (this.runs.has(runId)) {
      throw new RpcFault('run_id_conflict');
    }
    const experiment = optionalString(params, 'experimentSpecDigest');
    if (experiment !== undefined) {
      readExperiment(this.blobs, experiment);
    }
    let result: AdvanceResult;
    if (method === 'run') {
      const input = params as unknown as RunParams;
      if (isParallelRouterRequest(input.bundle)) {
        blockParallelRouterAdmission(input.bundle, this.langGraphOrchestration, bundle =>
          this.compiler.validateBundle(bundle),
        );
      }
      this.compiler.validateBundle(input.bundle);
      this.validateDeployment(input.bundle);
      if (this.langGraphOrchestration) {
        const { langGraphEntries, validateFrozenLoopEvidence, isAttributedLoop } = await import(
          './langgraph-orchestration.js'
        );
        validateFrozenLoopEvidence(input.bundle, input.entryArtifacts);
        const orchestrationEntries = await langGraphEntries(input.bundle);
        const nodeId = orchestrationEntries[input.bundle.entry]!;
        const staticCall = Object.values(input.bundle.graphs[input.bundle.entry]!.nodes).some(
          node => node.kind === 'call',
        );
        const staticLoop = Object.values(input.bundle.graphs[input.bundle.entry]!.nodes).some(
          node => node.kind === 'loop',
        );
        const attributedLoop = staticLoop && isAttributedLoop(input.bundle);
        if (attributedLoop && !this.langGraphAttributedEvaluation)
          throw new RpcFault(
            'validation_failed',
            'Attributed LangGraph evaluation is explicitly opt-in and disallows unisolated execution',
          );
        result = initRun(input, {
          ...now(),
          orchestrationEntries,
          orchestrationEntry: {
            backend: 'langgraph-v1',
            nodeId,
            ...(bridge ? { parallelBridge: true } : {}),
            ...(staticCall ? { staticCall: true } : {}),
            ...(staticLoop ? { staticLoop: true } : {}),
            ...(attributedLoop ? { attributedLoop: true } : {}),
          },
        });
      } else {
        result = initRun(input, now());
      }
      accepted(result);
      this.validateDebug(append(null, result));
      for (const ref of Object.values(input.entryArtifacts)) {
        try {
          if (ref.kind === 'git-ref') {
            if (this.trustedOnly) throw new Error('trusted-only does not accept Git artifacts');
            this.assets.validateEntry(ref);
          } else {
            this.compiler.verifyArtifact(ref);
          }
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
      this.validateDeployment(input.draftBundle);
      if (this.trustedOnly) this.validateDeployment(source.facts.bundle);
      const checkpointId = requiredString(params, 'checkpointId');
      const nowAtFork = now();
      const orchestration =
        source.facts.baseline.orchestration === 'langgraph-v1'
          ? await (await import('./langgraph-orchestration.js')).langGraphFlatForkWitness(
              source.events,
              checkpointId,
              input.draftBundle,
            )
          : undefined;
      let orchestrationEntries: Readonly<Record<string, string>> | undefined;
      if (orchestration?.scoredLoop) {
        if (!this.langGraphAttributedEvaluation || !experiment)
          throw new RpcFault(
            'fork_rejected',
            'Scored fork requires attributed opt-in and a pinned experiment',
          );
        const spec = readExperiment(this.blobs, experiment);
        const target = orchestration.nextTarget;
        const original =
          target.kind === 'node' &&
          source.facts.bundle.graphs[source.facts.bundle.entry]?.nodes[target.nodeId];
        const proposed =
          target.kind === 'node' &&
          input.draftBundle.graphs[input.draftBundle.entry]?.nodes[target.nodeId];
        if (
          spec.sourceRunId !== source.facts.runId ||
          spec.sourceCheckpointId !== checkpointId ||
          spec.sourceEventSeq !== orchestration.sourceEventSeq ||
          spec.sourceBundleDigest !== orchestration.sourceBundleDigest ||
          spec.targetLoopPath.length !== 0 ||
          target.kind !== 'node' ||
          spec.targetLoopNodeId !== target.nodeId ||
          !original ||
          original.kind !== 'loop' ||
          original.selection.kind !== 'best_evaluated' ||
          !proposed ||
          proposed.kind !== 'loop' ||
          proposed.selection.kind !== 'best_evaluated' ||
          spec.evalSpecManifestDigest !== original.selection.evalSpecDigest ||
          spec.evalGateSpec.evalSpecDigest !== original.selection.evalSpecDigest ||
          spec.evalSpecManifestDigest !== proposed.selection.evalSpecDigest ||
          spec.evalGateSpec.objectiveMetric !== original.selection.objectiveMetric ||
          spec.evalGateSpec.objectiveMetric !== proposed.selection.objectiveMetric ||
          spec.evalGateSpec.direction !== original.selection.direction ||
          spec.evalGateSpec.direction !== proposed.selection.direction
        )
          throw new RpcFault(
            'fork_rejected',
            'Scored fork does not match its pinned source and evaluation contract',
          );
        orchestrationEntries = await (
          await import('./langgraph-orchestration.js')
        ).langGraphEntries(input.draftBundle);
      }
      const fork = initFork(
        {
          newRunId: runId,
          sourceEvents: source.events,
          checkpointId,
          draftBundle: input.draftBundle,
          runMode: 'debug',
          ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
        },
        {
          ...nowAtFork,
          ...(orchestration ? { orchestrationFork: orchestration } : {}),
          ...(orchestrationEntries ? { orchestrationEntries } : {}),
        },
      );
      if (!fork.outcome.accepted) {
        throw new RpcFault('fork_rejected', fork.outcome.message, {
          diagnostics: 'diagnostics' in fork ? fork.diagnostics : [],
        });
      }
      this.validateDebug(append(null, fork));
      result = fork;
    }
    const snapshot = append(null, result);
    if (method !== 'run') {
      return this.publishAndDrain(
        null,
        snapshot,
        result.intents,
        command,
        experiment,
        holdBridgeStarts,
      );
    }
    const entries = Object.entries((params as unknown as RunParams).entryArtifacts).filter(
      ([, ref]) => ref.kind === 'git-ref',
    );
    // Verify all Blob references implied by the initial events before modifying refs.
    prepareBlobPins(this.blobs, runId, snapshot.events, experiment);
    try {
      for (const [port, ref] of entries) {
        this.assets.discardUncommittedEntry(runId, port, ref);
        this.assets.importEntry(runId, port, ref);
      }
      return await this.publishAndDrain(
        null,
        snapshot,
        result.intents,
        command,
        experiment,
        holdBridgeStarts,
      );
    } catch (error) {
      if (!this.store.hasRun(runId)) {
        for (const [port, ref] of entries) {
          this.assets.discardUncommittedEntry(runId, port, ref);
        }
      }
      throw error;
    }
  }

  private validateDebug(snapshot: RunSnapshot): void {
    const facts = snapshot.facts;
    if (facts.baseline.runMode !== 'debug') {
      return;
    }
    for (const graph of Object.values(facts.bundle.graphs)) {
      for (const [nodeId, node] of Object.entries(graph.nodes)) {
        if (node.kind !== 'exec' || node.runner.id === 'builtin:router') {
          continue;
        }
        if (this.policy?.(facts, nodeId, this.blobs).permissionPolicy?.trustedExecution !== true) {
          throw new RpcFault('debug_isolation_refused');
        }
        if (node.runner.id === 'codex') {
          requireCodexDebugCredentials(this.debugCredentials.codex ?? {});
        } else if (node.runner.id === 'agy') {
          requireAgyDebugCredentials(this.debugCredentials.agy ?? {});
        }
      }
    }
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

  private async advanceRun(snapshot: RunSnapshot, signal: Signal): Promise<AdvanceResult> {
    if (snapshot.facts.baseline.orchestration !== 'langgraph-v1') {
      return advance(snapshot.facts, signal, now());
    }
    const { langGraphAdvance } = await import('./langgraph-orchestration.js');
    return advance(snapshot.facts, signal, {
      ...now(),
      ...(await langGraphAdvance(snapshot.facts, signal)),
    });
  }

  private async flow(
    method: string,
    before: RunSnapshot,
    params: Params,
    command: CommandReceipt,
  ): Promise<RunSnapshot> {
    this.validateDeployment(before.facts.bundle);
    if (
      [
        'RunInitializedLangGraphLoopV1',
        'RunInitializedLangGraphAttributedLoopV1',
        'RunInitializedLangGraphScoredForkV1',
      ].includes(before.events[0]?.kind ?? '') &&
      (method === 'abort_iteration' || method === 'retry_step')
    ) {
      throw new RpcFault(
        'validation_failed',
        'Abort/retry semantics are not migrated for LangGraph Loop',
      );
    }
    const signal = this.signal(method, params);
    if (signal.kind === 'FlowRequested' && signal.action === 'submit') {
      const activation = Object.hasOwn(before.facts.activations, signal.targetActivationId)
        ? before.facts.activations[signal.targetActivationId]
        : undefined;
      const frame = activation && before.facts.frames[activation.frameInstanceId];
      const node = frame && before.facts.bundle.graphs[frame.graphDigest]?.nodes[activation.nodeId];
      if (
        node?.kind === 'exec' &&
        requiresConfirmedSubmit(node.runner.id) &&
        (typeof params.expectedEnvelopeDigest !== 'string' || !params.expectedEnvelopeDigest.length)
      ) {
        throw new RpcFault(
          'invalid_params',
          `${node.runner.id === 'codex' ? 'Codex' : 'AGY'} submission requires confirmed expectedEnvelopeDigest`,
        );
      }
      if (
        params.expectedEnvelopeDigest !== undefined &&
        ((activation && activation.nodeKind !== 'exec') ||
          typeof params.expectedEnvelopeDigest !== 'string')
      ) {
        throw new RpcFault('invalid_params');
      }
    }
    if (method === 'submit' || method === 'retry_step') {
      this.validateDebug(before);
    }
    const result = await this.advanceRun(before, signal);
    accepted(result);
    if ('feedbackRef' in signal && signal.feedbackRef) {
      if (this.trustedOnly && signal.feedbackRef.kind === 'git-ref') {
        throw new RpcFault('validation_failed', 'trusted-only does not accept Git artifacts');
      }
      this.compiler.verifyArtifact(signal.feedbackRef);
    }
    if (method === 'submit' && params.expectedEnvelopeDigest !== undefined) {
      return this.confirmSubmit(before, result, params as unknown as SubmitParams, command);
    }
    return this.publishAndDrain(before, append(before, result), result.intents, command);
  }

  private mutationResult(snapshot: RunSnapshot): MutationResult {
    return {
      accepted: true,
      runId: snapshot.facts.runId,
      headEventSeq: snapshot.facts.eventSeq,
      status: snapshot.facts.status,
      waitingReasons: projectWaitingReasons(snapshot.facts),
    };
  }

  private publishAndDrain(
    before: RunSnapshot | null,
    snapshot: RunSnapshot,
    intents: AdvanceResult['intents'],
    command: CommandReceipt,
    experiment?: string,
    holdBridgeStarts = false,
  ): Promise<RunSnapshot> {
    const pins = prepareBlobPins(
      this.blobs,
      snapshot.facts.runId,
      snapshot.events.slice(before?.events.length ?? 0),
      experiment,
    );
    this.store.commit({
      before,
      after: snapshot,
      intents,
      pins: [
        ...pins,
        ...this.assets.eventPins(
          snapshot.facts.runId,
          snapshot.events.slice(before?.events.length ?? 0),
        ),
      ],
      receipt: { ...command, kind: 'result', response: this.mutationResult(snapshot) },
      ...(experiment === undefined ? {} : { experimentSpecDigest: experiment }),
    });
    this.runs.set(snapshot.facts.runId, snapshot);
    return this.drain(snapshot, intents, holdBridgeStarts);
  }

  private async drain(
    snapshot: RunSnapshot,
    intents: readonly ActionIntent[],
    holdBridgeStarts = false,
  ): Promise<RunSnapshot> {
    this.validateDeployment(snapshot.facts.bundle);
    const queue = [...intents];
    for (let index = 0; index < queue.length; index++) {
      const intent = queue[index]!;
      if (holdBridgeStarts && intent.kind === 'start') continue;
      const runId = snapshot.facts.runId;
      if (
        intent.kind === 'start' &&
        this.store.executionKind(runId, intent.attemptId) === 'in_process' &&
        !this.store.claimStart(snapshot, intent)
      ) {
        continue;
      }
      if (
        (intent.kind === 'start' || intent.kind === 'stop') &&
        this.store.executionKind(runId, intent.attemptId) === 'process_group'
      ) {
        if (intent.kind === 'start') {
          this.schedule(async () => {
            const current = this.getRun(runId);
            if (this.store.claimStart(current, intent)) {
              await this.executeExternal(runId, intent);
            }
          });
        } else {
          this.schedule(() => this.stopExternal(runId, intent));
        }
        continue;
      }
      const signal = await reportIntent(this.compiler, this.blobs, snapshot.facts, intent);
      if (!signal) {
        this.store.finishOutbox(runId, intent.id, snapshot.facts.eventSeq);
        continue;
      }
      const committed = await this.commitReport(snapshot, intent, signal);
      snapshot = committed.snapshot;
      queue.push(...committed.intents);
    }
    return snapshot;
  }

  private async commitReport(
    snapshot: RunSnapshot,
    intent: ActionIntent,
    signal: AttemptReportedSignal,
  ) {
    const runId = snapshot.facts.runId;
    let advanceResult = await this.advanceRun(snapshot, signal);
    if (!advanceResult.outcome.accepted && signal.state === 'succeeded') {
      signal = {
        id: signal.id,
        kind: 'AttemptReported',
        attemptId: signal.attemptId,
        state: 'failed',
        error: `Invalid plugin output: ${advanceResult.outcome.code}`,
      };
      advanceResult = await this.advanceRun(snapshot, signal);
    }
    const next = append(snapshot, advanceResult);
    const pins = [
      ...prepareBlobPins(this.blobs, runId, advanceResult.events),
      ...this.assets.eventPins(runId, advanceResult.events),
    ];
    const execution = this.store.execution(runId, signal.attemptId);
    this.store.commit({
      before: snapshot,
      after: next,
      intents: advanceResult.intents,
      pins,
      completed: intent,
      receipt: {
        scope: [
          'internal',
          intent.kind === 'stop' ? 'stop_report' : 'attempt_report',
          runId,
          signal.attemptId,
        ],
        key: intent.kind === 'compile' ? intent.id : (execution?.launch_token ?? intent.id),
        method: signal.state,
        digest: computeCanonicalDigest(signal),
        kind: 'result',
        response: this.mutationResult(next),
      },
    });
    this.runs.set(runId, next);
    return { snapshot: next, intents: advanceResult.intents };
  }

  private async commitExternal(
    runId: string,
    intent: StartIntent,
    outcome: ExternalOutcome,
  ): Promise<void> {
    await this.serialized(async () => {
      const snapshot = this.getRun(runId);
      const row = this.store.execution(runId, intent.attemptId);
      if (
        !row ||
        row.stop_fence ||
        snapshot.facts.attempts[intent.attemptId]?.status !== 'running'
      ) {
        return;
      }
      let result: PluginExecuteResult = outcome.result;
      let unknown = outcome.unknown ?? false;
      try {
        if (
          !result ||
          typeof result !== 'object' ||
          (result.status !== 'succeeded' &&
            (result.status !== 'failed' || typeof result.error !== 'string'))
        ) {
          throw new Error('Invalid external result');
        }
        result = normalizeJsonValue(result);
      } catch (error) {
        result = { status: 'failed', error: String(error) };
        unknown = true;
      }
      if (result.status === 'succeeded') {
        try {
          this.assets.recoverOutputPins(runId, intent.attemptId, result.outputs);
          validateOutputs(this.compiler, snapshot.facts, intent.attemptId, result);
        } catch (error) {
          result = { status: 'failed', error: String(error) };
          unknown = true;
        }
      }
      let signal: AttemptReportedSignal =
        result.status === 'succeeded'
          ? {
              id: intent.id,
              kind: 'AttemptReported',
              attemptId: intent.attemptId,
              state: 'succeeded',
              outcome: result.outcome,
              outputs: result.outputs,
            }
          : {
              id: intent.id,
              kind: 'AttemptReported',
              attemptId: intent.attemptId,
              state: 'failed',
              error: result.error,
            };
      // Preflight the pure Kernel transition before persisting success. A rejected
      // plugin contract is an attempt failure, not a stranded staged result.
      if (signal.state === 'succeeded') {
        try {
          const checked = await this.advanceRun(snapshot, signal);
          if (!checked.outcome.accepted) {
            throw new Error(`Invalid plugin output: ${checked.outcome.code}`);
          }
        } catch (error) {
          result = { status: 'failed', error: String(error) };
          signal = {
            id: intent.id,
            kind: 'AttemptReported',
            attemptId: intent.attemptId,
            state: 'failed',
            error: result.error,
          };
        }
      }
      if (!this.store.stageResult(runId, intent.attemptId, result, unknown)) {
        return;
      }
      const committed = await this.commitReport(snapshot, intent, signal);
      await this.drain(committed.snapshot, committed.intents);
    });
  }

  private async executeExternal(runId: string, intent: StartIntent): Promise<void> {
    const outcome = await this.external.execute(this.getRun(runId).facts, intent);
    if (outcome) {
      await this.commitExternal(runId, intent, outcome);
    }
  }

  private async recoverExternal(runId: string, intent: StartIntent): Promise<void> {
    const outcome = await this.external.recover(this.getRun(runId).facts, intent, true);
    if (outcome === 'restart') {
      const snapshot = this.getRun(runId);
      if (this.store.claimStart(snapshot, intent)) {
        await this.executeExternal(runId, intent);
      }
    } else if (outcome) {
      await this.commitExternal(runId, intent, outcome);
    } else if (!this.store.execution(runId, intent.attemptId)?.stop_fence) {
      this.store.isolate(runId, intent.attemptId, 'Cannot establish process-group stop proof');
    }
  }

  private async stopExternal(
    runId: string,
    stop: Extract<ActionIntent, { kind: 'stop' }>,
  ): Promise<void> {
    const start = this.store.intent(runId, stop.attemptId, 'start');
    if (start?.kind !== 'start' || !(await this.external.stop(this.getRun(runId).facts, start))) {
      this.store.isolate(runId, stop.attemptId, 'Cannot establish process-group stop proof');
      return;
    }
    await this.serialized(async () => {
      const snapshot = this.getRun(runId);
      if (snapshot.facts.attempts[stop.attemptId]?.status !== 'stopping') {
        return;
      }
      const committed = await this.commitReport(snapshot, stop, {
        id: stop.id,
        kind: 'AttemptReported',
        attemptId: stop.attemptId,
        state: 'stopped',
      });
      await this.drain(committed.snapshot, committed.intents);
    });
  }

  private async recheck(params: Params): Promise<MutationResult> {
    const runId = requiredString(params, 'runId');
    this.validateDeployment(this.getRun(runId).facts.bundle);
    const attemptId = requiredString(params, 'attemptId');
    requiredString(params, 'actorId');
    const key = requiredString(params, 'idempotencyKey');
    const scope = receiptScope('recheck_recovery', runId, params);
    const digest = computeCanonicalDigest(params);
    const previous = this.store.receipt(scope, key);
    if (previous) {
      if (previous.digest !== digest) {
        throw new RpcFault('idempotency_conflict');
      }
      if (this.store.execution(runId, attemptId)?.phase === 'needs_recovery') {
        this.scheduleRecheck(runId, attemptId);
      }
      return structuredClone(previous.response as MutationResult);
    }
    const row = this.store.execution(runId, attemptId);
    if (row?.phase !== 'needs_recovery') {
      throw new RpcFault('stale_conflict', 'Attempt is not awaiting recovery');
    }
    const result = this.mutationResult(this.getRun(runId));
    this.store.recordReceipt({
      scope,
      key,
      method: 'recheck_recovery',
      digest,
      kind: 'result',
      response: result,
    });
    this.scheduleRecheck(runId, attemptId);
    return result;
  }

  private scheduleRecheck(runId: string, attemptId: string): void {
    const row = this.store.execution(runId, attemptId);
    const intent = this.store.intent(runId, attemptId, row?.stop_fence ? 'stop' : 'start');
    if (intent?.kind === 'stop') {
      this.schedule(() => this.stopExternal(runId, intent));
    } else if (intent?.kind === 'start') {
      this.schedule(() => this.recoverExternal(runId, intent));
    }
  }

  private async confirmSubmit(
    before: RunSnapshot,
    submitted: AdvanceResult,
    params: SubmitParams,
    command: CommandReceipt,
  ): Promise<RunSnapshot> {
    const simulated = append(before, submitted);
    const intent = submitted.intents.find(intent => intent.kind === 'compile');
    if (!intent) {
      throw new RpcFault('stale_conflict');
    }
    let envelope: ReturnType<Compiler['compile']>;
    try {
      envelope = this.compiler.compile(simulated.facts, intent);
    } catch (error) {
      if (
        error instanceof RpcFault &&
        ['Untrusted Codex executable', 'Untrusted AGY executable'].includes(error.message)
      ) {
        throw error;
      }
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
    return this.publishAndDrain(before, append(simulated, compiled), compiled.intents, command);
  }
}
