import {
  type ArtifactPointer,
  type ArtifactRef,
  type ExecStepNode,
  isEvaluationReportArtifact,
} from '@adf/kernel';
import { verifyEvalManifest } from '../execution/eval-manifest.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { BugTriageOperations } from './bug-triage.js';
import type { CompilerOptExecutor, CompilerOptSpec } from './compiler-opt.js';

interface SucceededWorkerStep {
  readonly attemptId: string;
  readonly envelopeDigest: string;
  readonly outcome: string;
  readonly outputs: Readonly<Record<string, ArtifactRef>>;
}

/**
 * Owner-side execution port. step must return an authenticated, committed
 * success or throw, and reconcile repeated keys by exact binding. None of
 * these callbacks decides a graph edge or loads graph code.
 */
export interface NativeWorkerPort {
  executeStep(input: {
    readonly key: string;
    readonly role: string;
    readonly node: ExecStepNode;
    readonly inputs: Readonly<Record<string, ArtifactRef>>;
  }): Promise<SucceededWorkerStep>;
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
    throw new Error(`Native worker output does not match committed attempt: ${port}`);
  }
  return artifact;
}

export function bugTriageWorkerOperations(
  worker: NativeWorkerPort,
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
        throw new Error('Unexpected native verification outcome');
      }
      return outcome;
    },
  };
}

function assertEvalSpec(blobs: BlobStore, spec: CompilerOptSpec, evaluator: ExecStepNode): void {
  if (
    evaluator.runner.id !== 'shell-evaluator' ||
    evaluator.runner.version !== 1 ||
    evaluator.config.evalSpecDigest !== spec.evalSpecDigest
  ) {
    throw new Error('Native compiler evaluator does not match the pinned EvalSpec');
  }
  const manifest = verifyEvalManifest(blobs, spec.evalSpecDigest);
  if (manifest.metric !== spec.metric || manifest.direction !== spec.direction) {
    throw new Error('Native compiler objective does not match the pinned EvalSpec');
  }
}

export function compilerOptWorkerOperations(
  worker: NativeWorkerPort,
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
      throw new Error('Native compiler input resolved to a different artifact');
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
    evaluate: async ({ spec, operationKey, candidate }) => {
      assertEvalSpec(blobs, spec, nodes.evaluate);
      const candidateArtifact = await resolve(candidate.ref);
      if (candidateArtifact.producerAttemptId !== candidate.attemptId)
        throw new Error('Native compiler candidate has a different producer');
      const receipt = await worker.executeStep({
        key: operationKey,
        role: 'evaluate',
        node: nodes.evaluate,
        inputs: { candidate: candidateArtifact },
      });
      const ref = output(receipt, 'report');
      if (!isEvaluationReportArtifact(ref))
        throw new Error('Invalid native compiler evaluation report');
      const report = ref.evalReport;
      if (
        report.evalSpecDigest !== spec.evalSpecDigest ||
        !matches(report.candidatePointer, candidate.ref) ||
        report.generatorEnvelopeDigest !== candidate.envelopeDigest ||
        report.evaluator.id !== nodes.evaluate.runner.id ||
        report.evaluator.version !== nodes.evaluate.runner.version ||
        report.evaluator.envelopeDigest !== receipt.envelopeDigest
      )
        throw new Error('Native compiler evaluation provenance mismatch');
      return {
        ref,
        attemptId: receipt.attemptId,
        candidate: report.candidatePointer,
        candidateAttemptId: candidateArtifact.producerAttemptId,
        generatorEnvelopeDigest: report.generatorEnvelopeDigest,
        evaluatorEnvelopeDigest: receipt.envelopeDigest,
        evalSpecDigest: report.evalSpecDigest,
        hardPassed: report.hardGatePassed,
        metrics: report.metrics,
      };
    },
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
