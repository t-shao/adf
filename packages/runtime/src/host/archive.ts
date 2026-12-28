import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureEvaluation } from '@adf/experiment';
import {
  type ArtifactPointer,
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import { type AgentSession, isAgentSession } from '../execution/session.js';
import { trajectoryLimit } from '../execution/supervisor.js';
import { deploymentRecord, unisolatedFacts } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import { processState, type ReceiptStore } from '../storage/receipt-store.js';
import { type ArchivedContext, pointerKey, samePointer, taskIdentity } from '../worker/identity.js';
import { observation } from '../worker/trajectory.js';
import type { SuccessfulResult } from '../worker/worker-port.js';
import { admittedAgent, commandRunner, evaluationRunner } from './runner-identities.js';

/** Scoped to a single host-opened run. Content alone never identifies its producer. */
export interface ArchiveRef {
  readonly attemptId: string;
  readonly port: string;
  readonly digest: string;
}

export interface ArchivedAttempt {
  readonly attemptId: string;
  readonly envelopeDigest: string;
  readonly result: SuccessfulResult;
  output(port: string): ArtifactRef;
  ref(port: string): ArchiveRef;
  text(port: string, maxBytes: number): string | undefined;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Operation does not match its committed evidence');
}

/** Owner-side read model. No scheduling, recovery, graph traversal or path access.
 * Callers select a registered run and project only authorized fields. */
export class RunArchive {
  readonly deployment: 'standard' | 'unisolated';

  constructor(
    readonly runId: string,
    private readonly receipts: ReceiptStore,
    private readonly blobs: BlobStore,
    private readonly manifestDigest?: string,
  ) {
    const file = join(blobs.dataDir, 'workflow-manifest.json');
    const stamp = lstatSync(file, { throwIfNoEntry: false });
    const pinned = receipts.workflowManifest(runId);
    const record = deploymentRecord(blobs.dataDir);
    const deploymentDigest = record === undefined ? undefined : digest(record);
    receipts.checkWorkerDeployment(stamp ? undefined : deploymentDigest);
    if (stamp || pinned !== undefined) {
      if (!stamp?.isFile()) throw new Error('Missing workflow deployment manifest');
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      const actual = digest(manifest);
      // Plain standard v1 templates predate the optional manifest receipt.
      const requiresPin =
        deploymentDigest ||
        manifest?.memory ||
        manifest?.workflow?.releases ||
        manifest?.task ||
        manifest?.workflow?.steps?.kind === 'registered';
      if (
        manifest?.version !== 'adf.workflow-manifest/v1' ||
        manifest.runId !== runId ||
        (manifestDigest !== undefined && manifestDigest !== actual) ||
        manifest.deploymentDigest !== deploymentDigest ||
        pinned !== (requiresPin ? actual : undefined)
      )
        throw new Error('Workflow deployment or manifest receipt mismatch');
      this.manifestDigest = actual;
    }
    if (record !== undefined) {
      const { consent } = JSON.parse(record);
      if (
        !consent ||
        record !== canonicalJson({ ...unisolatedFacts, dataDir: blobs.dataDir, consent })
      )
        throw new Error('Invalid archive deployment record');
    }
    this.deployment = record === undefined ? 'standard' : 'unisolated';
  }

  belongsTo(store: BlobStore, receipts?: ReceiptStore) {
    return this.blobs.dataDir === store.dataDir && (!receipts || receipts === this.receipts);
  }

  attempts(after = 0, limit = 50) {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200
    )
      throw new Error('Invalid archive page');
    return this.receipts.attempts(this.runId, after, limit);
  }

  /** Optional for old runs. Never infer inputs from similar outputs or sequence numbers. */
  context(attemptId: string): ArchivedContext | undefined {
    const row = this.receipts.processEvidence(this.runId, attemptId);
    if (!row?.binding) return;
    const ref = this.receipts.contextDescriptor(this.runId, attemptId, row.binding);
    if (!ref) return;
    const context: ArchivedContext = JSON.parse(this.blobs.read(ref, 128 * 1024).toString());
    check(
      attemptId === `attempt-${row.start_intent_id}` &&
        context.envelopeDigest === row.envelope_digest &&
        (this.manifestDigest === undefined || context.manifestDigest === this.manifestDigest) &&
        typeof context.role === 'string' &&
        typeof context.manifestDigest === 'string' &&
        typeof context.nodeDigest === 'string' &&
        context.inputs &&
        typeof context.inputs === 'object' &&
        !Array.isArray(context.inputs),
    );
    return context;
  }

  /** Undefined means an older run has no input index. Never grant new access on that basis. */
  consumed(attemptId: string, artifact: ArtifactRef, port?: string): boolean | undefined {
    const context = this.context(attemptId);
    return (
      context &&
      Object.entries(context.inputs).some(
        ([name, ref]) =>
          (port === undefined || port === name) &&
          ref.producerAttemptId === artifact.producerAttemptId &&
          samePointer(ref, artifact),
      )
    );
  }

  hasAttempt(
    attemptId: string,
    envelopeDigest: string,
    role?: string,
    input?: { port: string; ref: ArtifactPointer },
  ) {
    const row = this.receipts.execution(this.runId, attemptId);
    if (
      !row ||
      row.envelope_digest !== envelopeDigest ||
      attemptId !== `attempt-${row.start_intent_id}`
    )
      return false;
    if (!role) return true;
    const context = this.context(attemptId);
    if (context) {
      if (context.role !== role) return false;
      if (!input) return true;
      const bound = context.inputs[input.port];
      return !!bound && samePointer(bound, input.ref);
    }
    // Historic attempts lack port metadata. A committed output can still attest
    // to the exact role-specific input pointer, never just a matching digest.
    if (!input || row.phase !== 'succeeded') return false;
    const attempt = this.attempt(attemptId);
    return Object.keys(attempt.result.outputs).some(port =>
      attempt.output(port).parents.some(parent => samePointer(parent, input.ref)),
    );
  }

  resolveIdentity(identity: string): ArtifactRef {
    const artifact = JSON.parse(this.blobs.read(identity, 64 * 1024).toString()) as ArtifactRef;
    if (this.receipts.artifactDescriptor(pointerKey(artifact)) !== identity)
      throw new Error('Unknown artifact descriptor');
    return artifact;
  }

  resolveArtifact(pointer: ArtifactPointer): ArtifactRef {
    const identity = this.receipts.artifactDescriptor(pointerKey(pointer));
    if (!identity) throw new Error('Unknown artifact');
    const artifact = this.resolveIdentity(identity);
    check(samePointer(artifact, pointer));
    return artifact;
  }

  /** Read the task commit and its process evidence in the same database snapshot.
   * A checkpoint, a staged result or a matching content digest is insufficient. */
  private read(
    attemptId: string,
    expected?: { key: string; runner: ExecStepNode['runner'] },
  ): ArchivedAttempt {
    const row = this.receipts.processEvidence(this.runId, attemptId);
    check(
      row &&
        attemptId === `attempt-${row.start_intent_id}` &&
        row.phase === 'succeeded' &&
        !row.external_unknown &&
        row.task_state === 'completed' &&
        row.binding &&
        row.task_result &&
        row.task_result === row.staged_result_json,
    );
    if (expected) {
      check(
        row.start_intent_id === expected.key &&
          row.runner_id === expected.runner.id &&
          row.runner_version === expected.runner.version,
      );
    }
    const result = JSON.parse(row.task_result) as SuccessfulResult;
    check(result.status === 'succeeded');
    Object.freeze(result.outputs);
    Object.freeze(result);
    const output = (port: string) => {
      check(Object.hasOwn(result.outputs, port));
      const artifact = result.outputs[port];
      check(artifact?.producerAttemptId === attemptId);
      check(canonicalJson(this.resolveArtifact(artifact)) === canonicalJson(artifact));
      return Object.freeze(artifact);
    };
    const ref = (port: string) => ({ attemptId, port, digest: output(port).digest });
    const text = (port: string, maxBytes: number) => {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return;
      try {
        const bytes = this.blobs.read(output(port).digest, maxBytes);
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        // Missing, oversized and binary supplements are never substituted or truncated.
        return;
      }
    };
    return { attemptId, envelopeDigest: row.envelope_digest, result, output, ref, text };
  }

  committed(operation: string, runner: ExecStepNode['runner']) {
    const { key, attemptId } = taskIdentity(this.runId, operation);
    return this.read(attemptId, { key, runner });
  }

  attempt(attemptId: string) {
    return this.read(attemptId);
  }

  /** Resolve the standard report attached to this exact producer and evaluation.
   * Command checks have no structured report. Use the same receipt identity for
   * initial feedback and subsequent development reflection. */
  verifiedReport(candidate: ArchiveRef, verifierId: string, input?: string) {
    const producer = this.attempt(candidate.attemptId);
    const artifact = producer.output(candidate.port);
    const verifier = this.attempt(verifierId);
    const row = this.receipts.processEvidence(this.runId, verifierId);
    check(row && artifact.digest === candidate.digest);
    if (!this.consumed(verifierId, artifact, input))
      throw new Error('Feedback requires a matching verdict on the committed candidate');
    const ports = Object.keys(verifier.result.outputs).filter(
      port => verifier.result.outputs[port]?.kind === 'eval-report',
    );
    if (row.runner_id === commandRunner.id) {
      const { outcome, exitCode } = verifier.result;
      check(!ports.length && row.runner_version === commandRunner.version);
      if ((outcome !== 'pass' && outcome !== 'reject') || exitCode !== (outcome === 'pass' ? 0 : 1))
        throw new Error('Command exit code requires a matching verdict');
      const link = { attemptId: verifierId, envelopeDigest: verifier.envelopeDigest };
      return { digest: digest([link, candidate, outcome]), evalReport: undefined };
    }
    check(
      ports.length === 1 &&
        row.runner_id === evaluationRunner.id &&
        row.runner_version === evaluationRunner.version,
    );
    const report = verifier.output(ports[0]!);
    check(
      report.evalReport &&
        verifier.result.outcome === (report.evalReport.hardGatePassed ? 'pass' : 'reject'),
    );
    this.blobs.verify(report.digest);
    captureEvaluation(
      { ref: artifact, attemptId: producer.attemptId, envelopeDigest: producer.envelopeDigest },
      report.evalReport.evalSpecDigest,
      {
        attemptId: verifierId,
        evaluator: { ...evaluationRunner, envelopeDigest: verifier.envelopeDigest },
      },
      report,
    );
    return report;
  }

  /** Private owner access only. A stopped or failed agent may still have useful observations.
   * The capture authority is frozen before launch and is never inferred from legacy summaries. */
  trajectorySource(attemptId: string) {
    const row = this.receipts.processEvidence(this.runId, attemptId);
    check(row && attemptId === `attempt-${row.start_intent_id}`);
    if (!row.binding) return { status: 'unavailable' as const };
    const context = this.context(attemptId);
    if (!context) return { status: 'unavailable' as const };
    if (!context.trajectory) return { status: 'not_captured' as const };
    const runner = admittedAgent({ id: row.runner_id, version: row.runner_version });
    check(runner && context.trajectory.partition === 'development');
    if (!row.supervisor_marker) return { status: 'unavailable' as const };
    const source = observation(this.blobs, this.receipts, row, row.binding);
    if (!source) return { status: 'unavailable' as const };
    const evidence = {
      runId: this.runId,
      attemptId,
      runner,
      role: context.role,
      manifestDigest: context.manifestDigest,
      nodeDigest: context.nodeDigest,
      envelopeDigest: row.envelope_digest,
      state: processState(row.phase, row.external_unknown, row.task_state),
      ...context.trajectory,
      ...source,
    };
    if (source.status !== 'captured')
      return { status: source.status, bytes: source.bytes, digest: source.digest, evidence };
    const raw = this.blobs.read(source.digest, trajectoryLimit);
    check(raw.length === source.bytes);
    const prompt =
      source.promptDigest === undefined
        ? undefined
        : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            this.blobs.read(source.promptDigest, trajectoryLimit),
          );
    return { status: 'captured' as const, raw, prompt, evidence };
  }

  /** Recover only a session explicitly associated with this committed attempt. */
  session(attemptId: string): AgentSession | undefined {
    const attempt = this.attempt(attemptId);
    const identity = attempt.result.sessionDigest;
    if (!identity) return;
    const record = JSON.parse(this.blobs.read(identity, 64 * 1024).toString());
    check(
      record.version === 'adf.agent-session/v1' &&
        record.attemptId === attemptId &&
        record.envelopeDigest === attempt.envelopeDigest &&
        isAgentSession(record.session),
    );
    return record.session;
  }

  /** Resolve only the named output of a committed producer, never an arbitrary CAS key. */
  open(ref: ArchiveRef, maxBytes: number): Buffer {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error('Invalid archive read limit');
    const artifact = this.attempt(ref.attemptId).output(ref.port);
    check(ref.digest === artifact.digest);
    return this.blobs.read(artifact.digest, maxBytes);
  }
}
