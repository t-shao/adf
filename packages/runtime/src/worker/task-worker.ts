import { canonicalJson, computeCanonicalDigest } from '@adf/kernel';
import type { Compiler } from '../compiler.js';
import { validateStepOutputs } from '../execution/validate-step-outputs.js';
import { bindInputs, compileStep } from '../host/compile-step.js';
import { type RunnerGrants, resolveRunnerRole } from '../host/runner-policy.js';
import { traceOperation } from '../observability/tracing.js';
import { type HostPolicy, withWorkerDeployment } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import { taskIdentity } from './identity.js';
import type {
  BackendTask,
  ExecutionBackend,
  SuccessfulResult,
  TaskEvidence,
  TaskRequest,
  TaskStatus,
  WorkerPort,
} from './worker-port.js';

export { taskIdentity };

export class ReconciliationRequired extends Error {
  constructor(timedOutRunner?: string) {
    const reason = timedOutRunner ? ` (${timedOutRunner}_process_timeout)` : '';
    super(`Task needs reconciliation; the command will not be resubmitted${reason}`);
  }
}

function identity(request: TaskRequest) {
  if (!request.runId || !request.key || !/^[a-f0-9]{64}$/.test(request.manifestDigest))
    throw new Error('Task worker requires a bound owner request');
  // Keep existing durable IDs across backend refactoring.
  return taskIdentity(request.runId, request.key);
}

function bind(request: TaskRequest, envelopeDigest: string, bindings: BackendTask['bindings']) {
  if (
    request.expectedEnvelopeDigest !== undefined &&
    request.expectedEnvelopeDigest !== envelopeDigest
  )
    throw new Error('Approval does not match the compiled envelope');
  return {
    key: identity(request).key,
    manifestDigest: request.manifestDigest,
    inputDigest: computeCanonicalDigest([request.role, request.node, bindings, envelopeDigest]),
  };
}

export class TaskWorker implements WorkerPort {
  constructor(
    private readonly compiler: Compiler,
    private readonly policy: HostPolicy,
    private readonly blobs: BlobStore,
    private readonly backend: ExecutionBackend,
    private readonly runners: RunnerGrants = {},
  ) {}

  queryRun(runId: string) {
    return this.backend.queryRun(runId);
  }
  cancelRun(runId: string) {
    return this.backend.cancelRun(runId);
  }

  private async evidence(request: TaskRequest): Promise<TaskEvidence | undefined> {
    const { attemptId } = identity(request);
    const row = await this.backend.inspect(request.runId, attemptId);
    if (!row) return undefined;
    const binding = bind(request, row.envelopeDigest, bindInputs(request.node, request.inputs));
    if (
      row.bindingDigest !== computeCanonicalDigest(binding) ||
      row.runner.id !== request.node.runner.id ||
      row.runner.version !== request.node.runner.version
    )
      throw new Error('Task binding conflict');
    return row;
  }

  async queryStep(request: TaskRequest): Promise<TaskStatus> {
    const row = await this.evidence(request);
    if (!row) return { state: 'absent' };
    return {
      state: row.state,
      attemptId: identity(request).attemptId,
      envelopeDigest: row.envelopeDigest,
    };
  }

  executeStep(request: TaskRequest) {
    return withWorkerDeployment(this.policy, this.blobs.dataDir, () => this.run(request, true));
  }
  recoverStep(request: TaskRequest) {
    return withWorkerDeployment(this.policy, this.blobs.dataDir, () => this.run(request, false));
  }

  previewEnvelopeDigest(request: TaskRequest) {
    return withWorkerDeployment(this.policy, this.blobs.dataDir, () => {
      this.admit(request);
      this.backend.assertReady(request.node.runner);
      return this.compile(request).envelope.envelopeDigest;
    });
  }

  private admit(request: TaskRequest) {
    identity(request);
    const { node } = request;
    const role = resolveRunnerRole(node.runner, this.runners);
    if (
      !role ||
      (node.config.trajectory !== undefined && role !== 'agent') ||
      Object.values(node.inputs).some(
        port => port.kind === 'git-ref' || port.kind === 'eval-report',
      ) ||
      Object.values(node.outputs).some(
        port => port.kind === 'git-ref' || (role !== 'evaluator' && port.kind === 'eval-report'),
      ) ||
      node.writeScope !== undefined
    )
      throw new Error('Unsupported task worker node');
    if (
      role === 'agent' &&
      (!('executable' in node.config) ||
        !node.config.executable ||
        node.config.executable !== this.runners[node.runner.id]?.executable)
    )
      throw new Error('Agent executable does not match the workflow host grant');
    return role;
  }

  private async run(request: TaskRequest, maySubmit: boolean) {
    const role = this.admit(request);
    return traceOperation('executor', request.node.runner.id, async span => {
      const { runId } = request;
      const { attemptId } = identity(request);
      if ((await this.queryRun(runId)).cancellation)
        throw new Error('Run is fenced by cancellation');
      const existing = await this.evidence(request);
      if (!existing && !maySubmit) throw new Error('Cannot recover an absent task');
      if (existing?.state === 'failed' || existing?.state === 'stopped')
        throw new Error('Task is terminal');
      this.backend.assertReady(request.node.runner);
      if (role === 'agent' && !request.expectedEnvelopeDigest)
        throw new Error('Agent execution requires an approved envelope digest');
      const { envelope, bindings } = this.compile(request);
      const binding = bind(request, envelope.envelopeDigest, bindings);
      if (existing && existing.envelopeDigest !== envelope.envelopeDigest)
        throw new Error('Task binding conflict');
      const validate = (result: SuccessfulResult) => {
        if (result?.status !== 'succeeded') throw new Error('Invalid task worker receipt');
        validateStepOutputs(this.compiler, request.node, attemptId, result);
      };
      span.setAttribute('adf.receipt', existing?.state ?? 'new');
      const attributions = role === 'evaluator' ? await this.candidateAttributions(request) : {};
      const task = {
        runId,
        attemptId,
        binding,
        envelope,
        bindings,
        attributions,
        role: request.role,
        nodeDigest: computeCanonicalDigest(request.node),
      };
      try {
        if (!existing) await this.backend.submit(task, validate);
        else if (existing.state !== 'completed') await this.backend.reconcile(task, validate);
      } catch (error) {
        span.setAttribute(
          'adf.failure.kind',
          error instanceof ReconciliationRequired ? 'reconciliation_required' : 'execution_failed',
        );
        throw error;
      }
      const committed = existing?.state === 'completed' ? existing : await this.evidence(request);
      if (
        committed?.state !== 'completed' ||
        committed.envelopeDigest !== envelope.envelopeDigest
      ) {
        span.setAttribute('adf.failure.kind', 'reconciliation_required');
        throw new ReconciliationRequired();
      }
      validate(committed.result);
      return {
        attemptId,
        envelopeDigest: envelope.envelopeDigest,
        outcome: committed.result.outcome,
        ...(committed.result.exitCode === undefined ? {} : { exitCode: committed.result.exitCode }),
        outputs: committed.result.outputs,
      };
    });
  }

  private compile(request: TaskRequest) {
    const baseline = { runMode: 'debug', parameters: {} } as const;
    return compileStep(this.compiler, this.policy, this.blobs, {
      nodeId: request.role,
      node: request.node,
      artifacts: request.inputs,
      baseline,
    });
  }

  private async candidateAttributions(request: TaskRequest): Promise<BackendTask['attributions']> {
    const port = request.node.config.candidatePort;
    const candidate =
      typeof port === 'string' && Object.hasOwn(request.inputs, port)
        ? request.inputs[port]
        : undefined;
    const attempt = candidate?.producerAttemptId;
    const row = attempt ? await this.backend.inspect(request.runId, attempt) : undefined;
    const producer = row && resolveRunnerRole(row.runner, this.runners);
    if (
      !candidate ||
      !attempt ||
      row?.state !== 'completed' ||
      (producer !== 'command' && producer !== 'agent')
    ) {
      throw new Error('Candidate has no committed generator in this run');
    }
    const result = row.result;
    if (
      result.status !== 'succeeded' ||
      !result.outputs ||
      !Object.values(result.outputs).some(ref => canonicalJson(ref) === canonicalJson(candidate))
    ) {
      throw new Error('Candidate is not a committed generator output');
    }
    return {
      [attempt]: {
        runner: row.runner,
        envelopeDigest: row.envelopeDigest,
      },
    };
  }
}
