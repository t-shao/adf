import {
  captureEvaluation,
  type EvaluationCandidate,
  type EvaluationEvidence,
  type EvaluationObjective,
} from '@adf/experiment';
import {
  type ArtifactPointer,
  type ArtifactRef,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import { verifyEvalManifest } from '../execution/eval-manifest.js';
import type { MemoryRun } from '../host/memory/run.js';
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
  options: { readonly memory?: MemoryRun } = {},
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
      const { outcome, attemptId, envelopeDigest } = await run(key, 'verify', { candidate });
      if (outcome !== 'pass' && outcome !== 'reject') {
        throw new Error('Unexpected verification outcome');
      }
      if (memory && !memory.readOnly && diagnosis) {
        const repair = await worker.resolveIdentity(candidate);
        const analysis = await worker.resolveIdentity(diagnosis);
        memory.assertOutput('diagnose', analysis);
        memory.assertOutput('fix', repair);
        if (!repair.parents.some(parent => matches(parent, analysis))) {
          throw new Error('Diagnosis does not match the verified repair');
        }
        const candidateDigest = repair.digest;
        const diagnosisDigest = analysis.digest;
        const reportDigest = digest({
          attemptId,
          envelopeDigest,
          candidateDigest,
          diagnosisDigest,
          outcome,
        });
        const summary = `Repair ${candidateDigest.slice(0, 12)} verification result was ${outcome}.`;
        const fact = [
          summary,
          `Diagnosis ${diagnosisDigest}, candidate ${candidateDigest}, verifier envelope ${envelopeDigest}.`,
          'Verification applies only to the repair.',
        ].join(' ');
        for (const role of ['diagnose', 'fix']) {
          await memory.observe(role, { attemptId, reportDigest, summary, fact });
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

// Only project verified scalars and identities. Diagnostics and free text stay in the run.
function evaluationFeedback(
  spec: EvaluationObjective,
  evidence: EvaluationEvidence,
  report: ArtifactRef,
  strategyMetrics: readonly string[],
) {
  const outcome = evidence.hardPassed
    ? 'passed'
    : (report.evalReport?.failureCategory ?? 'rejected');
  const score = Object.hasOwn(evidence.metrics, spec.metric)
    ? evidence.metrics[spec.metric]
    : undefined;
  const metric = /^[a-zA-Z0-9_.-]{1,64}$/.test(spec.metric) ? spec.metric : 'objective';
  const result =
    score === undefined ? '' : ` ${metric}=${Number(score.toPrecision(6))} (${spec.direction}).`;
  // Only the pinned evaluator can attest to implementation features. Never infer adoption
  // from the prompt, an agent's description, the requested variant or free-form diagnostics.
  const strategies = strategyMetrics.filter(id => {
    const name = `adf.strategy.${id}`;
    return (
      name !== spec.metric && Object.hasOwn(evidence.metrics, name) && evidence.metrics[name] === 1
    );
  });
  const implementation = strategies.length
    ? {
        candidateDigest: evidence.candidate.digest,
        generatorEnvelopeDigest: evidence.generatorEnvelopeDigest,
        evalSpecDigest: evidence.evalSpecDigest,
        strategies,
        measurement: {
          hardPassed: evidence.hardPassed,
          metric,
          direction: spec.direction,
          ...(score === undefined ? {} : { value: score }),
        },
      }
    : undefined;
  const summary = implementation
    ? `${outcome}.${result} ${strategies.join(', ')}`.slice(0, 240)
    : `Candidate ${evidence.candidate.digest.slice(0, 12)} ${outcome}.${result}`;
  const fact = [
    `Candidate ${evidence.candidate.digest} ${outcome}.`,
    ...(score === undefined ? [] : [`Measured ${metric}=${score} (${spec.direction}).`]),
    ...(implementation
      ? [
          `Verifier observed ${strategies.join(', ')}. The outcome applies to the whole implementation.`,
        ]
      : []),
    `EvalSpec ${evidence.evalSpecDigest}, generator envelope ${evidence.generatorEnvelopeDigest}.`,
  ].join(' ');
  return {
    attemptId: evidence.attemptId,
    reportDigest: evidence.ref.digest,
    summary,
    fact,
    ...(implementation ? { implementation } : {}),
  };
}

/** Reusable normal-run operation. No baseline, optimizer or gate is required. */
export function evaluationOperation(worker: WorkflowWorker, blobs: BlobStore, node: ExecStepNode) {
  return createEvaluation(worker, blobs, node);
}

function createEvaluation(
  worker: WorkflowWorker,
  blobs: BlobStore,
  node: ExecStepNode,
  memory?: MemoryRun,
) {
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
      await memory.observe(
        'generate',
        evaluationFeedback(spec, evidence, report, memory.strategyMetrics),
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
  options: { readonly baselinePort?: 'baseline' | 'draft'; readonly memory?: MemoryRun } = {},
): CompilerOptExecutor {
  const baselinePort = options.baselinePort ?? 'baseline';
  const { memory } = options;
  const evaluate = createEvaluation(worker, blobs, nodes.evaluate, memory);
  const memoryDigest = memory?.manifest.snapshots.generate;
  if (memory && (!memoryDigest || !nodes.generate.config.memory)) {
    throw new Error('Compiler memory requires an approved generator snapshot');
  }
  async function resolve(pointer: ArtifactPointer): Promise<ArtifactRef> {
    const artifact = await worker.resolveArtifact(pointer);
    if (!matches(artifact, pointer)) {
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
