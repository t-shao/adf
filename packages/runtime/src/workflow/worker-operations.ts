import {
  captureEvaluation,
  type EvaluationCandidate,
  type EvaluationObjective,
} from '@adf/experiment';
import type { ArtifactPointer, ArtifactRef, ExecStepNode } from '@adf/kernel';
import { verifyEvalManifest } from '../execution/eval-manifest.js';
import { isEvaluator } from '../plugins/evaluators.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { SucceededWorkerStep, WorkerStep } from '../worker/worker-port.js';
import type { BugTriageOperations } from './bug-triage.js';
import type { CompilerOptExecutor } from './compiler-opt.js';

// A workflow receives no cancellation, backend selection or recovery authority.
export interface WorkflowWorker {
  executeStep(input: WorkerStep): Promise<SucceededWorkerStep>;
  resolveArtifact(pointer: ArtifactPointer): Promise<ArtifactRef>;
  resolveIdentity(identity: string): Promise<ArtifactRef>;
  recordIdentity(artifact: ArtifactRef): Promise<string>;
}

function matches(left: ArtifactPointer, right: ArtifactPointer): boolean {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}

function output(receipt: SucceededWorkerStep, port: string): ArtifactRef {
  const artifact = Object.hasOwn(receipt.outputs, port) ? receipt.outputs[port] : undefined;
  if (!artifact || artifact.producerAttemptId !== receipt.attemptId) {
    throw new Error(`Task worker output does not match committed attempt: ${port}`);
  }
  return artifact;
}

export function bugTriageWorkerOperations(
  worker: WorkflowWorker,
  nodes: Readonly<Record<'reproduce' | 'diagnose' | 'fix' | 'verify', ExecStepNode>>,
): BugTriageOperations {
  async function run(
    key: string,
    role: keyof typeof nodes,
    identities: Readonly<Record<string, string>>,
  ) {
    const inputs = Object.fromEntries(
      await Promise.all(
        Object.entries(identities).map(async ([port, identity]) => [
          port,
          await worker.resolveIdentity(identity),
        ]),
      ),
    );
    return worker.executeStep({ key, role, node: nodes[role], inputs });
  }
  return {
    reproduce: async ({ key, source }) =>
      worker.recordIdentity(output(await run(key, 'reproduce', { source }), 'reproduction')),
    diagnose: async ({ key, reproduction }) =>
      worker.recordIdentity(output(await run(key, 'diagnose', { reproduction }), 'diagnosis')),
    fix: async ({ key, reproduction, diagnosis, previous }) =>
      worker.recordIdentity(
        output(
          await run(key, 'fix', { reproduction, diagnosis, ...(previous ? { previous } : {}) }),
          'candidate',
        ),
      ),
    verify: async ({ key, candidate }) => {
      const { outcome } = await run(key, 'verify', { candidate });
      if (outcome !== 'pass' && outcome !== 'reject') {
        throw new Error('Unexpected verification outcome');
      }
      return outcome;
    },
  };
}

function assertEvalSpec(
  blobs: BlobStore,
  spec: EvaluationObjective,
  evaluator: ExecStepNode,
): void {
  if (!isEvaluator(evaluator.runner) || evaluator.config.evalSpecDigest !== spec.evalSpecDigest) {
    throw new Error('Evaluator does not match the pinned EvalSpec');
  }
  const manifest = verifyEvalManifest(blobs, spec.evalSpecDigest);
  if (manifest.metric !== spec.metric || manifest.direction !== spec.direction) {
    throw new Error('Evaluation objective does not match the pinned EvalSpec');
  }
}

/** Reusable normal-run operation. No baseline, optimizer or gate is required. */
export function evaluationOperation(worker: WorkflowWorker, blobs: BlobStore, node: ExecStepNode) {
  return async ({
    spec,
    operationKey,
    candidate,
  }: {
    spec: EvaluationObjective;
    operationKey: string;
    candidate: EvaluationCandidate;
  }) => {
    assertEvalSpec(blobs, spec, node);
    const { candidatePort, reportOutputPort, passOutcome, failOutcome } = node.config;
    if (typeof candidatePort !== 'string' || typeof reportOutputPort !== 'string')
      throw new Error('Missing evaluator ports');
    const artifact = await worker.resolveArtifact(candidate.ref);
    if (!matches(artifact, candidate.ref) || artifact.producerAttemptId !== candidate.attemptId)
      throw new Error('Evaluation candidate has a different producer');
    const receipt = await worker.executeStep({
      key: operationKey,
      role: 'evaluate',
      node,
      inputs: { [candidatePort]: artifact },
    });
    const report = output(receipt, reportOutputPort);
    const evidence = captureEvaluation(
      candidate,
      spec.evalSpecDigest,
      {
        attemptId: receipt.attemptId,
        evaluator: { ...node.runner, envelopeDigest: receipt.envelopeDigest },
      },
      report,
    );
    if (receipt.outcome !== (evidence.hardPassed ? passOutcome : failOutcome))
      throw new Error('Evaluation outcome mismatch');
    return evidence;
  };
}

export function compilerOptWorkerOperations(
  worker: WorkflowWorker,
  blobs: BlobStore,
  nodes: {
    readonly prepareBaseline: ExecStepNode;
    readonly generate: ExecStepNode;
    readonly evaluate: ExecStepNode;
    readonly consumeWinner: ExecStepNode;
  },
  options: { readonly baselinePort?: 'baseline' | 'draft' } = {},
): CompilerOptExecutor {
  const baselinePort = options.baselinePort ?? 'baseline';
  async function resolve(pointer: ArtifactPointer): Promise<ArtifactRef> {
    const artifact = await worker.resolveArtifact(pointer);
    if (!matches(artifact, pointer)) {
      throw new Error('Compiler input resolved to a different artifact');
    }
    return artifact;
  }

  return {
    prepare: async ({ operationKey, spec }) => {
      assertEvalSpec(blobs, spec, nodes.evaluate);
      const receipt = await worker.executeStep({
        key: operationKey,
        role: 'prepare_baseline',
        node: nodes.prepareBaseline,
        inputs: { source: await resolve(spec.source) },
      });
      return output(receipt, 'baseline');
    },
    generate: async ({ operationKey, baseline, incumbent }) => {
      const receipt = await worker.executeStep({
        key: operationKey,
        role: 'generate',
        node: nodes.generate,
        inputs: {
          [baselinePort]: await resolve(baseline),
          ...(incumbent ? { incumbent: await resolve(incumbent) } : {}),
        },
      });
      return {
        ref: output(receipt, 'candidate'),
        attemptId: receipt.attemptId,
        envelopeDigest: receipt.envelopeDigest,
      };
    },
    evaluate: evaluationOperation(worker, blobs, nodes.evaluate),
    consume: async ({ operationKey, winner }) =>
      output(
        await worker.executeStep({
          key: operationKey,
          role: 'consume_winner',
          node: nodes.consumeWinner,
          inputs: { best: await resolve(winner.candidate.ref) },
        }),
        'consumed',
      ),
  };
}
