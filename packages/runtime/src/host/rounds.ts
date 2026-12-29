import { captureEvaluation } from '@adf/experiment';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import type { AgentSession } from '../execution/session.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { ReceiptStore } from '../storage/receipt-store.js';
import { attemptInputs } from '../worker/identity.js';
import type { WorkerStep } from '../worker/worker-port.js';
import { type ArchivedAttempt, RunArchive } from './archive.js';
import type { MemoryRun } from './memory/run.js';
import { admittedAgent, commandRunner } from './runner-identities.js';
import type { WorkflowWorker } from './workflow-worker.js';

export interface RoundSource {
  readonly producerAttemptId: string;
  readonly attemptId: string;
  readonly reportDigest?: string;
}

export interface RoundEvidence {
  /** Private provenance. Project it out before returning a public history. */
  readonly source?: RoundSource;
  readonly session?: AgentSession | null;
  round: number;
  candidate: string;
  baseline?: string;
  verdict: 'passed' | 'failed' | 'invalid' | 'aborted';
  selected: boolean;
  metrics?: Readonly<Record<string, number>>;
  strategy?: { source: 'agent' | 'workflow'; text: string };
  report?: string;
  attachment?: string;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Round does not match its committed evidence');
}

function same(left: unknown, right: unknown) {
  check(canonicalJson(left) === canonicalJson(right));
}

/** Reconstruct a round from this run's committed operations. A checkpoint alone
 * must never grant access to arbitrary blobs or turn an unverified claim into a pass. */
export class RoundReader {
  private readonly archive: RunArchive;
  constructor(runId: string, port: WorkflowWorker, receipts: ReceiptStore, blobs: BlobStore) {
    this.archive = port.archive ?? new RunArchive(runId, receipts, blobs);
    check(this.archive.runId === runId && this.archive.belongsTo(blobs, receipts));
  }
  private committed(operation: string, node: ExecStepNode) {
    return this.archive.committed(operation, node.runner);
  }

  /** Compare a registered single-output role against an owner-pinned command check.
   * The prepared host supplies expected inputs. A graph's status is never a score. */
  commandEvaluation(
    producer: WorkerStep,
    output: string,
    verification: WorkerStep,
    controls: { manifestDigest: string; memory: MemoryRun; candidateInput?: string },
  ) {
    const { memory, manifestDigest } = controls;
    const memoryDigest = memory.manifest.snapshots[producer.role];
    check(
      memory.readOnly &&
        memoryDigest &&
        producer.role !== verification.role &&
        admittedAgent(producer.node.runner) &&
        Object.hasOwn(producer.node.outputs, output),
    );
    same(verification.node.runner, commandRunner);
    const resolve = (step: WorkerStep) => {
      const attempt = this.committed(step.key, step.node);
      const context = this.archive.context(attempt.attemptId);
      check(
        context?.manifestDigest === manifestDigest &&
          context.role === step.role &&
          context.nodeDigest === digest(step.node) &&
          !context.trajectory,
      );
      const bindings = Object.entries(memory.bind(step).inputs).map(([consumerPort, ref]) => ({
        consumerPort,
        ref,
      }));
      same(context.inputs, attemptInputs(bindings));
      return attempt;
    };
    const generator = resolve(producer);
    const generated = generator.output(output);
    memory.assertOutput(producer.role, generated);
    const verifier = resolve(verification);
    const passed = verifier.result.outcome === 'pass';
    check(
      this.archive.consumed(
        verifier.attemptId,
        generated,
        controls.candidateInput ?? 'candidate',
      ) &&
        (passed || verifier.result.outcome === 'reject') &&
        verifier.result.exitCode === (passed ? 0 : 1),
    );
    return this.commandResult(
      generator,
      generated,
      verifier,
      passed,
      memoryDigest,
      producer.node,
      verification.node,
      'command-verification',
    );
  }

  private commandResult(
    generator: ArchivedAttempt,
    generated: ArtifactRef,
    verifier: ArchivedAttempt,
    passed: boolean,
    memoryDigest: string,
    producer: ExecStepNode,
    checkNode: ExecStepNode,
    reportId: string,
  ) {
    const { id, version, digest: content } = generated;
    const candidate = {
      ref: { id, version, digest: content },
      attemptId: generator.attemptId,
      envelopeDigest: generator.envelopeDigest,
      memoryDigest,
    };
    const evalSpecDigest = digest(checkNode);
    const evaluator = { ...checkNode.runner, envelopeDigest: verifier.envelopeDigest };
    const payload = {
      candidatePointer: candidate.ref,
      generatorEnvelopeDigest: candidate.envelopeDigest,
      evaluator,
      evalSpecDigest,
      hardGatePassed: passed,
      metrics: {},
      ...(!passed ? { failureCategory: 'correctness_failed' as const } : {}),
    };
    const report: ArtifactRef = {
      id: reportId,
      version: 1,
      kind: 'eval-report',
      digest: digest(payload),
      parents: [candidate.ref],
      producerAttemptId: verifier.attemptId,
      evalReport: payload,
    };
    const evaluation = captureEvaluation(
      candidate,
      evalSpecDigest,
      { attemptId: verifier.attemptId, evaluator },
      report,
    );
    return { candidate, evaluation, report, variantDigest: digest(producer) };
  }
}
