import { join } from 'node:path';
import { canonicalJson, type ExecStepNode, normalizeJsonValue } from '@adf/kernel';
import type { Compiler } from '../compiler.js';
import type { ExecutionContext } from '../execution/capabilities.js';
import { ExternalExecution, type StartIntent } from '../execution/external.js';
import { candidateIsolationBackend, requireAgentIsolation } from '../execution/isolation.js';
import type { RunnerGrants } from '../host/runner-policy.js';
import { type TaskInput, taskMaterializer } from '../host/task-inputs.js';
import { agentAdapter } from '../plugins/agent-adapters.js';
import { isEvaluator } from '../plugins/evaluators.js';
import type { HostPolicy } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import { FileLock } from '../storage/owner-lock.js';
import { processState, type ReceiptStore } from '../storage/receipt-store.js';
import { cancelProcessGroup } from './cancellation.js';
import { type ArchivedContext, attemptInputs, describeArtifact } from './identity.js';
import { ReconciliationRequired, TaskWorker } from './task-worker.js';
import { archiveObservation, clearResult, trajectoryGrant } from './trajectory.js';
import type {
  BackendTask,
  ExecutionBackend,
  SuccessfulResult,
  TaskEvidence,
  WorkerPort,
} from './worker-port.js';

export function createLocalWorker(
  compiler: Compiler,
  policy: HostPolicy,
  blobs: BlobStore,
  store: ReceiptStore,
  runners: RunnerGrants = {},
  inputs: readonly TaskInput[] = [],
): WorkerPort {
  const backend = new LocalProcessBackend(compiler, policy, blobs, store, runners, inputs);
  return new TaskWorker(compiler, policy, blobs, backend, runners);
}

class LocalProcessBackend implements ExecutionBackend {
  private readonly external: ExternalExecution;

  constructor(
    compiler: Compiler,
    private readonly policy: HostPolicy,
    private readonly blobs: BlobStore,
    private readonly store: ReceiptStore,
    runners: RunnerGrants,
    inputs: readonly TaskInput[],
  ) {
    const refuseGit = () => {
      throw new Error('Shell slice has no Git write capability');
    };
    this.external = new ExternalExecution(
      store,
      compiler,
      blobs,
      {
        checkout: refuseGit,
        snapshot: refuseGit,
        ...(inputs.length ? { materializeInput: taskMaterializer(inputs, blobs) } : {}),
      },
      1000,
      Object.keys(runners).length ? policy.debugCredentials : {},
    );
  }

  assertReady(runner: ExecStepNode['runner']) {
    if (isEvaluator(runner) && candidateIsolationBackend() === 'none')
      throw new Error('Evaluator requires managed OS candidate isolation');
    const adapter = agentAdapter(runner);
    if (adapter) {
      if (requireAgentIsolation() === 'none')
        throw new Error('Agent requires managed OS Agent isolation');
      adapter.validateCredentials(this.policy.debugCredentials[adapter.scope] ?? {});
    }
  }

  async queryRun(runId: string) {
    return {
      cancellation: this.store.cancellation(runId),
      executions: this.store.recentProcesses(runId),
    };
  }

  async cancelRun(runId: string) {
    await cancelProcessGroup(this.blobs, runId, this.store);
    const phase = this.store.cancellation(runId);
    if (!phase) throw new Error('Cancellation fence missing');
    return phase;
  }

  async inspect(runId: string, attemptId: string): Promise<TaskEvidence | undefined> {
    const row = this.store.processEvidence(runId, attemptId);
    if (!row) return undefined;
    if (!row.binding || attemptId !== `attempt-${row.start_intent_id}`)
      throw new Error('Incomplete process binding');
    const evidence = {
      bindingDigest: row.binding,
      envelopeDigest: row.envelope_digest,
      runner: { id: row.runner_id, version: row.runner_version },
    };
    const state = processState(row.phase, row.external_unknown, row.task_state);
    if (state !== 'completed') return { ...evidence, state };
    if (!row.task_result || row.staged_result_json !== row.task_result)
      throw new Error('Conflicting process receipt');
    const result = JSON.parse(row.task_result);
    if (result?.status !== 'succeeded') throw new Error('Invalid committed result');
    return { ...evidence, state, result };
  }

  submit(task: BackendTask, validate: (result: SuccessfulResult) => void) {
    return this.supervise(task, validate, 'submit');
  }

  reconcile(task: BackendTask, validate: (result: SuccessfulResult) => void) {
    return this.supervise(task, validate, 'reconcile');
  }

  private async supervise(
    task: BackendTask,
    validate: (result: SuccessfulResult) => void,
    mode: 'submit' | 'reconcile',
  ) {
    const lock = FileLock.tryAcquire(join(this.blobs.dataDir, 'worker.lock'));
    if (!lock) throw new Error('Task worker slot is already active');
    try {
      await this.runLocked(task, validate, mode);
    } finally {
      lock.release();
    }
  }

  private async runLocked(
    task: BackendTask,
    validate: (result: SuccessfulResult) => void,
    mode: 'submit' | 'reconcile',
  ) {
    const { binding, runId, attemptId, envelope, bindings, attributions } = task;
    const intent: StartIntent = { id: binding.key, kind: 'start', attemptId, envelope };
    const adapter = agentAdapter(envelope.plugin);
    if (mode === 'submit' && adapter?.checkSession)
      adapter.checkSession(
        String(envelope.payload.executable),
        this.policy.debugCredentials[adapter.scope] ?? {},
      );
    const context: ArchivedContext | undefined =
      task.role && task.nodeDigest && mode === 'submit'
        ? {
            role: task.role,
            ...trajectoryGrant(envelope),
            nodeDigest: task.nodeDigest,
            manifestDigest: binding.manifestDigest,
            envelopeDigest: envelope.envelopeDigest,
            inputs: attemptInputs(bindings),
          }
        : undefined;
    const descriptor = context && (await this.blobs.putBytes(Buffer.from(canonicalJson(context))));
    const claim = this.store.claimProcess(
      binding,
      {
        runId,
        attemptId,
        intentId: binding.key,
        ...(descriptor && { contextDigest: descriptor.digest }),
        envelopeDigest: envelope.envelopeDigest,
        runner: envelope.plugin,
      },
      mode,
    );
    if (claim.state === 'completed') return;
    const baseline = { runMode: 'debug', parameters: {} } as const;
    const row = this.store.execution(runId, attemptId);
    if (!row) throw new Error('Process has no reservation');
    const config = envelope.payload.config as { inputFiles?: Readonly<Record<string, string>> };
    const facts: ExecutionContext = {
      runId,
      baseline,
      inheritedAttemptAttributions: attributions,
      attempts: {
        [attemptId]: {
          createdSeq: row.execution_seq,
          status: 'running',
          runner: envelope.plugin,
          bindings,
          ...(config?.inputFiles && { inputFiles: config.inputFiles }),
          compiledContext: { envelopeDigest: envelope.envelopeDigest },
        },
      },
    };
    const result =
      claim.state === 'new'
        ? await this.external.execute(facts, intent)
        : await this.external.recover(facts, intent, false);
    if (result && result !== 'restart' && envelope.toolPermissions?.trajectory === 'development')
      await archiveObservation(this.blobs, this.store, runId, attemptId);
    const current =
      result && result !== 'restart' ? this.store.execution(runId, attemptId) : undefined;
    if (!result || result === 'restart' || result.unknown || current?.external_unknown) {
      this.store.markTaskUnknown(binding);
      if (result && result !== 'restart' && result.timedOut) {
        clearResult(this.blobs, current);
        throw new ReconciliationRequired(envelope.plugin.id);
      }
      return;
    }
    if (result.result.status === 'failed') {
      // ExternalExecution has confirmed stop. Never persist raw plugin diagnostics.
      if (current?.phase === 'launched') {
        this.store.finishProcess(binding, row, { status: 'failed' });
        clearResult(this.blobs, current);
      } else {
        this.store.markTaskUnknown(binding);
      }
      throw new Error(`Shell attempt failed: ${result.result.error}`);
    }
    const normalized = normalizeJsonValue(result.result);
    validate(normalized);
    // Embedded workers and the workflow host publish the same committed evidence,
    // even if the owner process stops before its next graph checkpoint.
    const artifacts = [];
    for (const output of Object.values(normalized.outputs)) {
      artifacts.push(await describeArtifact(this.blobs, output));
    }
    this.store.finishProcess(binding, row, normalized, artifacts);
    clearResult(this.blobs, current);
  }
}
