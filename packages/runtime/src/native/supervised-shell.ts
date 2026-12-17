import { join } from 'node:path';
import {
  type ArtifactRef,
  computeCanonicalDigest,
  type ExecStepNode,
  normalizeJsonValue,
} from '@adf/kernel';
import type { Compiler } from '../compiler.js';
import type { ExecutionContext } from '../execution/capabilities.js';
import { ExternalExecution, type StartIntent } from '../execution/external.js';
import type { HostPolicy } from '../policy.js';
import { validateStepOutputs } from '../run-state.js';
import type { BlobStore } from '../storage/blob-store.js';
import { FileLock } from '../storage/owner-lock.js';
import { compileNativeStep } from './compile-step.js';
import type { NativeReceipts } from './receipts.js';

interface ShellRequest {
  readonly runId: string;
  readonly key: string;
  readonly manifestDigest: string;
  readonly role: string;
  readonly node: ExecStepNode;
  readonly inputs: Readonly<Record<string, ArtifactRef>>;
}

/**
 * Embedded proof of the native worker boundary: use the stock shell plugin
 * and its supervisor, never a second graph or a raw command execution hook.
 * Only a host-approved non-Git deterministic shell node is in this slice.
 */
export class NativeSupervisedShell {
  private readonly external: ExternalExecution;

  constructor(
    private readonly compiler: Compiler,
    private readonly policy: HostPolicy,
    private readonly blobs: BlobStore,
    private readonly store: NativeReceipts,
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
    );
  }

  async executeStep(request: ShellRequest) {
    if (
      request.node.runner.id !== 'shell-exec' ||
      request.node.runner.version !== 1 ||
      [...Object.values(request.node.inputs), ...Object.values(request.node.outputs)].some(
        port => port.kind === 'git-ref' || port.kind === 'eval-report',
      ) ||
      request.node.writeScope !== undefined
    ) {
      throw new Error('Unsupported native shell worker node');
    }
    if (!request.runId || !request.key || !/^[a-f0-9]{64}$/.test(request.manifestDigest)) {
      throw new Error('Native shell requires a bound owner request');
    }
    const lock = FileLock.tryAcquire(join(this.blobs.dataDir, 'native-worker.lock'));
    if (!lock) throw new Error('Native shell worker is already active');
    try {
      return await this.executeLocked(request);
    } finally {
      lock.release();
    }
  }

  private async executeLocked(request: ShellRequest) {
    const baseline = { runMode: 'debug', parameters: {} } as const;
    const { envelope, bindings } = compileNativeStep(this.compiler, this.policy, this.blobs, {
      nodeId: request.role,
      node: request.node,
      artifacts: request.inputs,
      baseline,
    });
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
    const claim = this.store.claimProcess(binding, {
      runId: request.runId,
      attemptId,
      intentId: intent.id,
      envelopeDigest: envelope.envelopeDigest,
    });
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
      this.store.markTaskUnknown(binding);
      throw new Error(
        'Native supervision needs reconciliation; the command will not be resubmitted',
      );
    }
    if (result.result.status === 'failed') {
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
}
