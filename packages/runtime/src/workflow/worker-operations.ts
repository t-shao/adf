import {
  captureEvaluation,
  type EvaluationCandidate,
  type EvaluationObjective,
} from '@adf/experiment';
import type { ArtifactPointer, ArtifactRef, ExecStepNode } from '@adf/kernel';
import { verifyEvalManifest } from '../execution/eval-manifest.js';
import type { RunArchive } from '../host/archive.js';
import { isEvaluator } from '../plugins/evaluators.js';
import type { BlobStore } from '../storage/blob-store.js';
import { samePointer, taskIdentity } from '../worker/identity.js';
import type { SucceededWorkerStep, WorkerStep } from '../worker/worker-port.js';
import type { BugTriageOperations } from './bug-triage.js';
import type { CompilerOptExecutor } from './compiler-opt.js';
import { evaluationFeedback, verificationFeedback, type WorkflowMemory } from './feedback.js';
import { repairKey } from './keys.js';

// A workflow receives no cancellation, backend selection or recovery authority.
export interface WorkflowWorker {
  readonly archive?: RunArchive;
  proposal?(
    iteration: number,
    candidate: EvaluationCandidate,
    node: ExecStepNode,
  ): Promise<string | undefined>;
  executeStep(input: WorkerStep): Promise<SucceededWorkerStep>;
  resolveArtifact(pointer: ArtifactPointer): Promise<ArtifactRef>;
  resolveIdentity(identity: string): Promise<ArtifactRef>;
  recordIdentity(artifact: ArtifactRef): Promise<string>;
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
  options: { readonly memory?: WorkflowMemory } = {},
): BugTriageOperations {
  const { memory } = options;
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
    const request = { key, role, node: nodes[role], inputs };
    return worker.executeStep(memory ? memory.bind(request) : request);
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
    verify: async ({ key, candidate, diagnosis }) => {
      if (memory && !memory.readOnly && !diagnosis)
        throw new Error('Missing verification diagnosis');
      const verification = await run(key, 'verify', { candidate });
      const { outcome, attemptId, envelopeDigest, exitCode } = verification;
      if (outcome !== 'pass' && outcome !== 'reject') {
        throw new Error('Unexpected verification outcome');
      }
      // Only 0 and 1 convey a verdict. A verifier error must not drive retries or feedback.
      if (exitCode !== undefined && exitCode !== (outcome === 'pass' ? 0 : 1)) return 'abort';
      // Legacy shell receipts have no exit code. Preserve their route without learning
      // from an ambiguous rejection on replay.
      if (exitCode === undefined && outcome === 'reject' && nodes.verify.config.nonZeroExitOutcome)
        return outcome;
      if (memory && !memory.readOnly && diagnosis) {
        const repair = await worker.resolveIdentity(candidate);
        const analysis = await worker.resolveIdentity(diagnosis);
        memory.assertOutput('diagnose', analysis);
        memory.assertOutput('fix', repair);
        if (!repair.parents.some(parent => samePointer(parent, analysis))) {
          throw new Error('Diagnosis does not match the verified repair');
        }
        const feedback = verificationFeedback(
          { attemptId, envelopeDigest, outcome },
          repair,
          analysis,
        );
        const { archive } = worker;
        const producer = repair.producerAttemptId;
        const trial =
          archive && producer && analysis.producerAttemptId
            ? {
                archive,
                candidate: { attemptId: producer, port: 'candidate', digest: repair.digest },
                verification,
                ...(outcome === 'reject' && { failurePort: 'regression' }),
                sources: {
                  reproduction: taskIdentity(archive.runId, repairKey(archive, 'reproduce'))
                    .attemptId,
                  diagnosis: analysis.producerAttemptId,
                  candidate: producer,
                  ...(nodes.fix.outputs.strategy && { strategy: producer }),
                  ...(verification.outputs.regression && { regression: attemptId }),
                },
              }
            : undefined;
        for (const role of ['diagnose', 'fix']) {
          await memory.observe(role, feedback, trial);
        }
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
  return createEvaluation(worker, blobs, node);
}

function createEvaluation(
  worker: WorkflowWorker,
  blobs: BlobStore,
  node: ExecStepNode,
  memory?: WorkflowMemory,
  generator?: ExecStepNode,
) {
  return async ({
    iteration,
    spec,
    operationKey,
    candidate,
  }: {
    spec: EvaluationObjective;
    iteration?: number;
    operationKey: string;
    candidate: EvaluationCandidate;
  }) => {
    assertEvalSpec(blobs, spec, node);
    const { candidatePort, reportOutputPort, passOutcome, failOutcome } = node.config;
    if (typeof candidatePort !== 'string' || typeof reportOutputPort !== 'string')
      throw new Error('Missing evaluator ports');
    const artifact = await worker.resolveArtifact(candidate.ref);
    if (!samePointer(artifact, candidate.ref) || artifact.producerAttemptId !== candidate.attemptId)
      throw new Error('Evaluation candidate has a different producer');
    if (memory) {
      if (candidate.memoryDigest !== memory.manifest.snapshots.generate) {
        throw new Error('Evaluation candidate has a different memory snapshot');
      }
      memory.assertOutput('generate', artifact);
    }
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
    if (memory && !memory.readOnly) {
      const context = memory.context;
      const proposal =
        context?.includeStrategy && generator?.outputs.strategy && iteration
          ? await worker.proposal?.(iteration, candidate, generator)
          : undefined;
      await memory.observe(
        'generate',
        evaluationFeedback(spec, evidence, report, memory.strategyMetrics, context, proposal),
        worker.archive && {
          archive: worker.archive,
          candidate: { attemptId: candidate.attemptId, port: 'candidate', digest: artifact.digest },
          verification: receipt,
          ...(!evidence.hardPassed && { failurePort: reportOutputPort }),
          sources: {
            candidate: candidate.attemptId,
            ...(generator?.outputs.strategy && { strategy: candidate.attemptId }),
            [reportOutputPort]: receipt.attemptId,
          },
        },
      );
    }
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
  options: { readonly baselinePort?: 'baseline' | 'draft'; readonly memory?: WorkflowMemory } = {},
): CompilerOptExecutor {
  const baselinePort = options.baselinePort ?? 'baseline';
  const { memory } = options;
  const evaluate = createEvaluation(worker, blobs, nodes.evaluate, memory, nodes.generate);
  const memoryDigest = memory?.manifest.snapshots.generate;
  if (memory && (!memoryDigest || !nodes.generate.config.memory)) {
    throw new Error('Compiler memory requires an approved generator snapshot');
  }
  async function resolve(pointer: ArtifactPointer): Promise<ArtifactRef> {
    const artifact = await worker.resolveArtifact(pointer);
    if (!samePointer(artifact, pointer)) {
      throw new Error('Compiler input resolved to a different artifact');
    }
    return artifact;
  }

  return {
    ...(memory && memoryDigest
      ? { memory: { digest: memoryDigest, readOnly: memory.readOnly } }
      : {}),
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
      const request = {
        key: operationKey,
        role: 'generate',
        node: nodes.generate,
        inputs: {
          [baselinePort]: await resolve(baseline),
          ...(incumbent ? { incumbent: await resolve(incumbent) } : {}),
        },
      };
      const receipt = await worker.executeStep(memory ? memory.bind(request) : request);
      const ref = output(receipt, 'candidate');
      memory?.assertOutput('generate', ref);
      return {
        ref,
        attemptId: receipt.attemptId,
        envelopeDigest: receipt.envelopeDigest,
        ...(memoryDigest ? { memoryDigest } : {}),
      };
    },
    evaluate,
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
