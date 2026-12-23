import type { EvaluationCandidate, EvaluationEvidence, EvaluationObjective } from '@adf/experiment';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import type { RunArchive } from '../host/archive.js';
import type { RunFeedback } from '../host/feedback/evidence.js';
import type { ArchiveSelection } from '../host/feedback/materials.js';
import { type FeedbackContextPolicy, validProposal } from '../host/feedback/scope.js';
import { admittedAgent } from '../host/runner-identities.js';
import type { WorkerStep } from '../worker/worker-port.js';
import { compilerKey } from './keys.js';

/** Workflow operations bind approved inputs and report verified outcomes. They have no
 * project lookup, retrieval, export, correction or publication capability. */
export interface WorkflowMemory {
  readonly readOnly: boolean;
  readonly manifest: { readonly snapshots: Readonly<Record<string, string>> };
  readonly context?: FeedbackContextPolicy | undefined;
  readonly strategyMetrics: readonly string[];
  bind(request: WorkerStep): WorkerStep;
  assertOutput(role: string, output: ArtifactRef): void;
  observe(role: string, feedback: RunFeedback, trial?: ArchiveSelection): Promise<void>;
}

export function compilerGeneration(
  archive: RunArchive,
  iteration: number,
  candidate: EvaluationCandidate,
  node: ExecStepNode,
) {
  const generator = archive.committed(
    compilerKey(archive.runId, 'generate', iteration),
    node.runner,
  );
  const generated = generator.output('candidate');
  if (
    candidate.attemptId !== generator.attemptId ||
    candidate.envelopeDigest !== generator.envelopeDigest ||
    canonicalJson(candidate.ref) !== canonicalJson(generated)
  ) {
    throw new Error('Candidate does not match the committed generator');
  }
  return { generator, generated };
}

/** A note is a sibling output of the producer. It cannot attest to implementation. */
export function compilerProposal(
  archive: RunArchive,
  iteration: number,
  candidate: EvaluationCandidate,
  node: ExecStepNode,
) {
  if (!node.outputs.strategy || !admittedAgent(node.runner)) return;
  const { generator } = compilerGeneration(archive, iteration, candidate, node);
  return generator.text('strategy', 8192)?.trim() || undefined;
}

export function verificationDigest(
  receipt: { attemptId: string; envelopeDigest: string; outcome: 'pass' | 'reject' },
  repair: ArtifactRef,
  analysis: ArtifactRef,
): string {
  const { attemptId, envelopeDigest, outcome } = receipt;
  const candidateDigest = repair.digest;
  const diagnosisDigest = analysis.digest;
  return digest({
    attemptId,
    envelopeDigest,
    candidateDigest,
    diagnosisDigest,
    outcome,
  });
}

export function verificationFeedback(
  receipt: { attemptId: string; envelopeDigest: string; outcome: 'pass' | 'reject' },
  repair: ArtifactRef,
  analysis: ArtifactRef,
): RunFeedback {
  const { attemptId, envelopeDigest, outcome } = receipt;
  const candidateDigest = repair.digest;
  const diagnosisDigest = analysis.digest;
  const reportDigest = verificationDigest(receipt, repair, analysis);
  const summary = `Repair ${candidateDigest.slice(0, 12)} verification result was ${outcome}.`;
  const fact = [
    summary,
    `Diagnosis ${diagnosisDigest}, candidate ${candidateDigest}, verifier envelope ${envelopeDigest}.`,
    'Verification applies only to the repair.',
  ].join(' ');
  return { attemptId, reportDigest, summary, fact };
}

// Context is an opt-in supplement. Only approved numeric measurements and a bounded
// proposal can cross runs. The note cannot attest to a strategy or a result.
function contextFor(
  measurements: EvaluationEvidence['metrics'],
  policy?: FeedbackContextPolicy,
  proposal?: string,
) {
  if (!policy) return;
  const metrics = Object.fromEntries(
    (policy.metrics ?? [])
      .filter(key => Object.hasOwn(measurements, key) && Number.isFinite(measurements[key]))
      .map(key => [key, measurements[key]!]),
  );
  const note = policy.includeStrategy && validProposal(proposal) ? proposal : undefined;
  if (!note && !Object.keys(metrics).length) return;
  return { ...(note && { proposal: note }), ...(Object.keys(metrics).length && { metrics }) };
}

export function evaluationFeedback(
  spec: EvaluationObjective,
  evidence: EvaluationEvidence,
  report: ArtifactRef,
  strategyMetrics: readonly string[],
  policy?: FeedbackContextPolicy,
  proposal?: string,
): RunFeedback {
  const context = contextFor(evidence.metrics, policy, proposal);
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
  const implementation = {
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
  };
  const summary = strategies.length
    ? `${outcome}.${result} ${strategies.join(', ')}`.slice(0, 240)
    : `Candidate ${evidence.candidate.digest.slice(0, 12)} ${outcome}.${result}`;
  const fact = [
    `Candidate ${evidence.candidate.digest} ${outcome}.`,
    ...(score === undefined ? [] : [`Measured ${metric}=${score} (${spec.direction}).`]),
    ...(strategies.length
      ? [
          `Verifier observed ${strategies.join(', ')}. The outcome applies to the whole implementation.`,
        ]
      : []),
    `EvalSpec ${evidence.evalSpecDigest}, generator envelope ${evidence.generatorEnvelopeDigest}.`,
  ].join(' ');
  return {
    attemptId: evidence.attemptId,
    reportDigest: evidence.ref.digest,
    ...(context && { context }),
    summary,
    fact,
    ...(strategies.length ? { implementation } : { evalSpecDigest: evidence.evalSpecDigest }),
  };
}
