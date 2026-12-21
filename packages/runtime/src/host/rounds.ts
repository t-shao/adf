import {
  captureEvaluation,
  type EvaluationCandidate,
  type EvaluationEvidence,
  verifyEvaluation,
} from '@adf/experiment';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import type { BlobStore } from '../storage/blob-store.js';
import type { ReceiptStore } from '../storage/receipt-store.js';
import { taskIdentity } from '../worker/task-worker.js';
import type { SuccessfulResult, WorkerPort } from '../worker/worker-port.js';
import { repairKey } from '../workflow/bug-triage.js';
import {
  type CompilerOptSpec,
  compilerKey,
  selectCandidate,
  type Winner,
} from '../workflow/compiler-opt.js';
import type { WorkflowWorker } from '../workflow/worker-operations.js';
import type { MemoryRun } from './memory/run.js';
import { admittedAgent, commandRunner } from './runner-identities.js';

/** All inherited content is copied to the new run's CAS. No receipt is copied. */
export interface CompilerSeed {
  readonly baseline: ArtifactRef;
  readonly incumbent: (Winner & { candidate: EvaluationCandidate & { ref: ArtifactRef } }) | null;
  readonly report?: ArtifactRef;
}

export interface RoundEvidence {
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

interface CompilerNodes {
  prepareBaseline: ExecStepNode;
  generate: ExecStepNode;
  evaluate: ExecStepNode;
  consumeWinner: ExecStepNode;
}

interface Selection {
  iteration: number;
  spec: CompilerOptSpec;
  baseline: ArtifactRef;
  candidate: EvaluationCandidate;
  evaluation: EvaluationEvidence;
  incumbent: Winner | null;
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
  private iteration = 0;
  private best: Winner | null = null;
  constructor(
    private readonly runId: string,
    private readonly port: WorkflowWorker,
    private readonly receipts: ReceiptStore,
    private readonly blobs: BlobStore,
    private readonly sourceContent?: string,
    private readonly start?: CompilerSeed,
  ) {
    this.best = start?.incumbent ?? null;
  }

  /** Snapshot only values needed by the next generate node. */
  async seed(baseline: ArtifactRef): Promise<CompilerSeed> {
    if (!this.best) return { baseline, incumbent: null };
    const { candidate, evaluation } = this.best;
    const ref = await this.port.resolveArtifact(candidate.ref);
    const report = await this.port.resolveArtifact(evaluation.ref);
    return { baseline, incumbent: { ...this.best, candidate: { ...candidate, ref } }, report };
  }

  private async inherited(spec: CompilerOptSpec) {
    const start = this.start;
    if (!start) return;
    same(await this.port.resolveArtifact(start.baseline), start.baseline);
    if (!start.incumbent) return;
    const { candidate, evaluation, score } = start.incumbent;
    check(start.report && evaluation.hardPassed && score === evaluation.metrics[spec.metric]);
    same(await this.port.resolveArtifact(candidate.ref), candidate.ref);
    same(await this.port.resolveArtifact(evaluation.ref), start.report);
    verifyEvaluation(candidate, evaluation, spec.evalSpecDigest, start.report);
  }

  private committed(operation: string, node: ExecStepNode) {
    const { key, attemptId } = taskIdentity(this.runId, operation);
    const row = this.receipts.processEvidence(this.runId, attemptId);
    check(
      row &&
        row.start_intent_id === key &&
        row.phase === 'succeeded' &&
        !row.external_unknown &&
        row.task_state === 'completed' &&
        row.binding &&
        row.task_result &&
        row.task_result === row.staged_result_json &&
        row.runner_id === node.runner.id &&
        row.runner_version === node.runner.version,
    );
    const result = JSON.parse(row.task_result) as SuccessfulResult;
    check(result.status === 'succeeded');
    const output = async (name: string) => {
      const ref = result.outputs[name];
      check(ref?.producerAttemptId === attemptId);
      same(await this.port.resolveArtifact(ref), ref);
      return ref;
    };
    return { attemptId, envelopeDigest: row.envelope_digest, result, output };
  }

  private async summary(
    node: ExecStepNode,
    producer: ReturnType<RoundReader['committed']>,
  ): Promise<Pick<RoundEvidence, 'strategy'>> {
    if (!node.outputs.strategy) return {};
    try {
      const ref = await producer.output('strategy');
      const text = this.blobs.read(ref.digest, 8192).toString('utf8').trim();
      if (text)
        return { strategy: { source: admittedAgent(node.runner) ? 'agent' : 'workflow', text } };
    } catch {
      // An unavailable or oversized description cannot affect the measured result.
    }
    return {};
  }

  private async evaluation(
    iteration: number,
    candidate: EvaluationCandidate,
    evaluation: EvaluationEvidence,
    spec: CompilerOptSpec,
    nodes: CompilerNodes,
  ) {
    const generator = this.committed(
      compilerKey(this.runId, 'generate', iteration),
      nodes.generate,
    );
    const generated = await generator.output('candidate');
    same(candidate.ref, generated);
    check(
      candidate.attemptId === generator.attemptId &&
        candidate.envelopeDigest === generator.envelopeDigest,
    );
    const evaluator = this.committed(
      compilerKey(this.runId, 'evaluate', iteration),
      nodes.evaluate,
    );
    const report = verifyEvaluation(
      candidate,
      evaluation,
      spec.evalSpecDigest,
      await evaluator.output('report'),
    );
    check(
      evaluation.attemptId === evaluator.attemptId &&
        evaluation.evaluator.envelopeDigest === evaluator.envelopeDigest &&
        evaluator.result.outcome === (evaluation.hardPassed ? 'pass' : 'reject'),
    );
    return { generator, generated, report };
  }

  /** Validate the selected result without reading the entire checkpoint history. */
  async confirmDelivery(values: unknown, spec: CompilerOptSpec, nodes: CompilerNodes) {
    const { incumbent, iteration, consumed } = values as Selection & { consumed: ArtifactRef };
    check(
      incumbent &&
        Number.isSafeInteger(iteration) &&
        iteration > 0 &&
        iteration <= spec.maxIterations,
    );
    const { candidate, evaluation, score } = incumbent;
    check(
      evaluation.hardPassed && Number.isFinite(score) && score === evaluation.metrics[spec.metric],
    );
    const receipt = this.committed(
      compilerKey(this.runId, 'consume', iteration),
      nodes.consumeWinner,
    );
    same(await receipt.output('consumed'), consumed);
    check(
      consumed.digest === candidate.ref.digest &&
        consumed.parents.some(
          parent =>
            parent.id === candidate.ref.id &&
            parent.version === candidate.ref.version &&
            parent.digest === candidate.ref.digest,
        ),
    );
    if (this.start?.incumbent?.candidate.attemptId === candidate.attemptId) {
      same(incumbent, this.start.incumbent);
      await this.inherited(spec);
      return;
    }
    for (let round = 1; round <= iteration; round++) {
      const { attemptId } = taskIdentity(this.runId, compilerKey(this.runId, 'generate', round));
      if (attemptId === candidate.attemptId) {
        const proof = await this.evaluation(round, candidate, evaluation, spec, nodes);
        return (await this.summary(nodes.generate, proof.generator)).strategy;
      }
    }
    throw new Error('No committed producing round for this delivery');
  }

  async compiler(
    values: unknown,
    spec: CompilerOptSpec,
    nodes: CompilerNodes,
  ): Promise<RoundEvidence> {
    const state = values as Selection;
    const { iteration, candidate, evaluation } = state;
    check(
      iteration === this.iteration + 1 &&
        iteration <= spec.maxIterations &&
        spec.runId === this.runId,
    );
    same(state.spec, spec);
    if (iteration === 1) await this.inherited(spec);
    const baseline =
      this.start?.baseline ??
      (await this.committed(compilerKey(this.runId, 'prepare', 0), nodes.prepareBaseline).output(
        'baseline',
      ));
    same(state.baseline, baseline);
    check(baseline.digest === (this.sourceContent ?? spec.source.digest));
    const { generator, generated, report } = await this.evaluation(
      iteration,
      candidate,
      evaluation,
      spec,
      nodes,
    );
    const { eligible, best } = selectCandidate(spec, candidate, evaluation, this.best);
    same(state.incumbent, best);
    this.best = best;
    this.iteration = iteration;
    return {
      round: iteration,
      candidate: generated.digest,
      baseline: baseline.digest,
      verdict: eligible ? 'passed' : evaluation.hardPassed ? 'invalid' : 'failed',
      selected: best?.candidate.attemptId === candidate.attemptId,
      report: report.digest,
      metrics: evaluation.metrics,
      ...(report.evalReport.diagnosticsRef
        ? { attachment: report.evalReport.diagnosticsRef.digest }
        : {}),
      ...(await this.summary(nodes.generate, generator)),
    };
  }

  private async verification(values: unknown, nodes: { fix: ExecStepNode; verify: ExecStepNode }) {
    const { iteration, candidate, outcome, runId } = values as {
      iteration: number;
      candidate: string;
      outcome?: string;
      runId: string;
    };
    check(Number.isSafeInteger(iteration) && iteration > 0 && runId === this.runId);
    const generator = this.committed(repairKey({ runId }, 'fix', iteration), nodes.fix);
    const generated = await generator.output('candidate');
    same(await this.port.resolveIdentity(candidate), generated);
    const verifier = this.committed(repairKey({ runId }, 'verify', iteration), nodes.verify);
    const { exitCode, outcome: result } = verifier.result;
    check(result === 'pass' || result === 'reject');
    const passed = result === 'pass';
    const aborted = exitCode !== undefined && exitCode !== (passed ? 0 : 1);
    check((outcome === 'verified') === (!aborted && passed) && (outcome === 'aborted') === aborted);
    return { iteration, generated, generator, verifier, aborted, passed };
  }

  /** Only for an isolated one-round fix comparison. Recheck both task bindings
   * against the worker before projecting the verifier's actual 0/1 exit code. */
  async repairEvaluation(
    values: unknown,
    nodes: { fix: ExecStepNode; verify: ExecStepNode },
    controls: { runner: Pick<WorkerPort, 'queryStep'>; manifestDigest: string; memory: MemoryRun },
  ) {
    const { generator, generated, verifier, passed, iteration } = await this.verification(
      values,
      nodes,
    );
    const { maxIterations, outcome, diagnosis, reproduction } = values as {
      maxIterations: number;
      outcome: string;
      diagnosis: string;
      reproduction: string;
    };
    const { runner, manifestDigest, memory } = controls;
    const memoryDigest = memory.manifest.snapshots.fix;
    check(iteration === 1 && maxIterations === 1 && memory.readOnly && memoryDigest);
    check(outcome === (passed ? 'verified' : 'budget_exhausted'));
    same(nodes.verify.runner, commandRunner);
    check(verifier.result.exitCode === (passed ? 0 : 1));
    const analysis = await this.port.resolveIdentity(diagnosis);
    memory.assertOutput('diagnose', analysis);
    memory.assertOutput('fix', generated);
    const runId = this.runId;
    for (const role of ['fix', 'verify'] as const) {
      const inputs =
        role === 'fix'
          ? { diagnosis: analysis, reproduction: await this.port.resolveIdentity(reproduction) }
          : { candidate: generated };
      const status = await runner.queryStep({
        runId,
        manifestDigest,
        ...memory.bind({ role, key: repairKey({ runId }, role, 1), node: nodes[role], inputs }),
      });
      const expected = role === 'fix' ? generator : verifier;
      check(
        status.state === 'completed' &&
          status.attemptId === expected.attemptId &&
          status.envelopeDigest === expected.envelopeDigest,
      );
    }
    const { id, version, digest: content } = generated;
    const candidate = {
      ref: { id, version, digest: content },
      attemptId: generator.attemptId,
      envelopeDigest: generator.envelopeDigest,
      memoryDigest,
    };
    const evalSpecDigest = digest(nodes.verify);
    const evaluator = { ...nodes.verify.runner, envelopeDigest: verifier.envelopeDigest };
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
      id: 'repair-verification',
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
    return { candidate, evaluation, report, variantDigest: digest(nodes.fix) };
  }

  async confirmRepair(values: unknown, nodes: { fix: ExecStepNode; verify: ExecStepNode }) {
    const { generator, passed, aborted } = await this.verification(values, nodes);
    check(passed && !aborted);
    return (await this.summary(nodes.fix, generator)).strategy;
  }

  async repair(
    values: unknown,
    nodes: { fix: ExecStepNode; verify: ExecStepNode },
    baseline?: string,
  ): Promise<RoundEvidence> {
    const { iteration, generated, generator, aborted, passed } = await this.verification(
      values,
      nodes,
    );
    check(iteration === this.iteration + 1);
    this.iteration = iteration;
    return {
      round: iteration,
      candidate: generated.digest,
      ...(baseline ? { baseline } : {}),
      verdict: aborted ? 'aborted' : passed ? 'passed' : 'failed',
      selected: !aborted && passed,
      ...(await this.summary(nodes.fix, generator)),
    };
  }
}
