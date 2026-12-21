import type { EvaluationEvidence, EvaluationObjective } from '@adf/experiment';
import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import type { RunFeedback } from '../host/feedback/evidence.js';
import type { WorkerStep } from '../worker/worker-port.js';

/** Workflow operations bind approved inputs and report verified outcomes. They have no
 * project lookup, retrieval, export, correction or publication capability. */
export interface WorkflowMemory {
  readonly readOnly: boolean;
  readonly manifest: { readonly snapshots: Readonly<Record<string, string>> };
  readonly strategyMetrics: readonly string[];
  bind(request: WorkerStep): WorkerStep;
  assertOutput(role: string, output: ArtifactRef): void;
  observe(role: string, feedback: RunFeedback): Promise<void>;
}

export function verificationFeedback(
  receipt: { attemptId: string; envelopeDigest: string; outcome: 'pass' | 'reject' },
  repair: ArtifactRef,
  analysis: ArtifactRef,
): RunFeedback {
  const { attemptId, envelopeDigest, outcome } = receipt;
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
  return { attemptId, reportDigest, summary, fact };
}

// Only project verified scalars and identities. Diagnostics and free text stay in the run.
export function evaluationFeedback(
  spec: EvaluationObjective,
  evidence: EvaluationEvidence,
  report: ArtifactRef,
  strategyMetrics: readonly string[],
): RunFeedback {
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
    summary,
    fact,
    ...(strategies.length ? { implementation } : { evalSpecDigest: evidence.evalSpecDigest }),
  };
}
