import { join } from 'node:path';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest,
  type ExecStepNode,
  normalizeJsonValue,
} from '@adf/kernel';
import type { Span } from '@opentelemetry/api';
import type { Compiler } from '../compiler.js';
import type { ExecutionContext } from '../execution/capabilities.js';
import { requireCodexDebugCredentials } from '../execution/codex-toolchain.js';
import { ExternalExecution, type StartIntent } from '../execution/external.js';
import { candidateIsolationBackend, requireAgentIsolation } from '../execution/isolation.js';
import { validateStepOutputs } from '../execution/validate-step-outputs.js';
import type { HostPolicy } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import { FileLock } from '../storage/owner-lock.js';
import { compileNativeStep } from './compile-step.js';
import type { NativeReceipts } from './receipts.js';
import { traceNative } from './tracing.js';

interface ShellRequest {
  readonly runId: string;
  readonly key: string;
  readonly manifestDigest: string;
  readonly role: string;
  readonly node: ExecStepNode;
  readonly inputs: Readonly<Record<string, ArtifactRef>>;
  readonly expectedEnvelopeDigest?: string;
}

/**
 * Embedded proof of the native worker boundary: use the stock shell plugin
 * and its supervisor, never a second graph or a raw command execution hook.
 * Owner-approved built-ins only. Agent admission is opt-in and gated by the caller.
 */
export class NativeSupervisedShell {
  private readonly external: ExternalExecution;

  constructor(
    private readonly compiler: Compiler,
    private readonly policy: HostPolicy,
    private readonly blobs: BlobStore,
    private readonly store: NativeReceipts,
    private readonly allowCodex = false,
  ) {
    const refuseGit = () => {
      throw new Error('Native shell slice has no Git write capability');
    };
    this.external = new ExternalExecution(
      store,
      compiler,
      blobs,
      { checkout: refuseGit, snapshot: refuseGit },
      1000,
      allowCodex ? policy.debugCredentials : {},
    );
  }

  async executeStep(request: ShellRequest) {
    const { node } = request;
    const evaluating = node.runner.id === 'shell-evaluator';
    const codex = this.allowCodex && node.runner.id === 'codex';
    if (
      (node.runner.id !== 'shell-exec' && !evaluating && !codex) ||
      node.runner.version !== 1 ||
      Object.values(node.inputs).some(
        port => port.kind === 'git-ref' || port.kind === 'eval-report',
      ) ||
      Object.values(node.outputs).some(
        port => port.kind === 'git-ref' || (!evaluating && port.kind === 'eval-report'),
      ) ||
      node.writeScope !== undefined
    )
      throw new Error('Unsupported native shell worker node');
    if (evaluating && candidateIsolationBackend() === 'none')
      throw new Error('Native evaluator requires managed OS candidate isolation');
    if (codex) {
      if (requireAgentIsolation() === 'none')
        throw new Error('Native Codex requires managed OS Agent isolation');
      requireCodexDebugCredentials(this.policy.debugCredentials.codex ?? {});
    }
    if (!request.runId || !request.key || !/^[a-f0-9]{64}$/.test(request.manifestDigest)) {
      throw new Error('Native shell requires a bound owner request');
    }
    return traceNative('executor', node.runner.id, async span => {
      const lock = FileLock.tryAcquire(join(this.blobs.dataDir, 'native-worker.lock'));
      if (!lock) throw new Error('Native shell worker is already active');
      try {
        return await this.executeLocked(request, span);
      } finally {
        lock.release();
      }
    });
  }

  previewEnvelopeDigest(request: ShellRequest): string {
    return this.compile(request).envelope.envelopeDigest;
  }

  private compile(request: ShellRequest) {
    const baseline = { runMode: 'debug', parameters: {} } as const;
    return {
      baseline,
      ...compileNativeStep(this.compiler, this.policy, this.blobs, {
        nodeId: request.role,
        node: request.node,
        artifacts: request.inputs,
        baseline,
      }),
    };
  }

  private async executeLocked(request: ShellRequest, span: Span) {
    const { baseline, envelope, bindings } = this.compile(request);
    if (
      request.expectedEnvelopeDigest !== undefined &&
      request.expectedEnvelopeDigest !== envelope.envelopeDigest
    )
      throw new Error('Native approval does not match the compiled envelope');
    const identity = computeCanonicalDigest(['native-process/v1', request.runId, request.key]);
    const binding = {
      key: identity,
      manifestDigest: request.manifestDigest,
      inputDigest: computeCanonicalDigest([
        request.role,
        request.node,
        bindings,
        envelope.envelopeDigest,
      ]),
    };
    const attemptId = `attempt-${identity}`;
    const intent: StartIntent = { id: identity, kind: 'start', attemptId, envelope };
    const attributions = this.candidateAttributions(request);
    const claim = this.store.claimProcess(binding, {
      runId: request.runId,
      attemptId,
      intentId: intent.id,
      envelopeDigest: envelope.envelopeDigest,
      runner: envelope.plugin,
    });
    span.setAttribute('adf.receipt', claim.state);
    if (claim.state === 'completed') {
      const saved = claim.result as {
        status: 'succeeded';
        outcome: string;
        outputs: Record<string, ArtifactRef>;
      };
      if (saved?.status !== 'succeeded') throw new Error('Invalid native supervisor receipt');
      validateStepOutputs(this.compiler, request.node, attemptId, saved);
      return {
        attemptId,
        envelopeDigest: envelope.envelopeDigest,
        outcome: saved.outcome,
        outputs: saved.outputs,
      };
    }
    const row = this.store.execution(request.runId, attemptId);
    if (!row) throw new Error('Native process has no reservation');
    const facts: ExecutionContext = {
      runId: request.runId,
      baseline,
      inheritedAttemptAttributions: attributions,
      attempts: {
        [attemptId]: {
          createdSeq: row.execution_seq,
          status: 'running',
          runner: envelope.plugin,
          bindings,
          compiledContext: { envelopeDigest: envelope.envelopeDigest },
        },
      },
    };
    const result =
      claim.state === 'new'
        ? await this.external.execute(facts, intent)
        : await this.external.recover(facts, intent, false);
    if (
      !result ||
      result === 'restart' ||
      result.unknown ||
      this.store.execution(request.runId, attemptId)?.external_unknown
    ) {
      span.setAttribute('adf.failure.kind', 'reconciliation_required');
      this.store.markTaskUnknown(binding);
      throw new Error(
        'Native supervision needs reconciliation; the command will not be resubmitted',
      );
    }
    if (result.result.status === 'failed') {
      span.setAttribute('adf.failure.kind', 'execution_failed');
      this.store.markTaskUnknown(binding);
      throw new Error(`Native shell attempt failed: ${result.result.error}`);
    }
    const normalized = normalizeJsonValue(result.result);
    validateStepOutputs(this.compiler, request.node, attemptId, normalized);
    this.store.finishProcess(binding, row, normalized);
    return {
      attemptId,
      envelopeDigest: envelope.envelopeDigest,
      outcome: normalized.outcome,
      outputs: normalized.outputs,
    };
  }

  private candidateAttributions(
    request: ShellRequest,
  ): NonNullable<ExecutionContext['inheritedAttemptAttributions']> {
    if (request.node.runner.id !== 'shell-evaluator') return {};
    const port = request.node.config.candidatePort;
    const candidate =
      typeof port === 'string' && Object.hasOwn(request.inputs, port)
        ? request.inputs[port]
        : undefined;
    const attempt = candidate?.producerAttemptId;
    const row = attempt ? this.store.execution(request.runId, attempt) : undefined;
    if (
      !candidate ||
      !attempt ||
      row?.phase !== 'succeeded' ||
      (row.runner_id !== 'shell-exec' && !(this.allowCodex && row.runner_id === 'codex')) ||
      row.runner_version !== 1 ||
      !row.staged_result_json
    ) {
      throw new Error('Native candidate has no committed generator in this run');
    }
    const result = JSON.parse(row.staged_result_json) as {
      status: string;
      outputs?: Record<string, ArtifactRef>;
    };
    if (
      result.status !== 'succeeded' ||
      !result.outputs ||
      !Object.values(result.outputs).some(ref => canonicalJson(ref) === canonicalJson(candidate))
    ) {
      throw new Error('Native candidate is not a committed generator output');
    }
    return {
      [attempt]: {
        runner: { id: row.runner_id, version: row.runner_version },
        envelopeDigest: row.envelope_digest,
      },
    };
  }
}
