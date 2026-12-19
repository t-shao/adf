import {
  type ArtifactPointer,
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest,
  type EvaluationReportPayload,
  isEvaluationReportArtifact,
} from '@adf/kernel';

export interface EvaluationObjective {
  readonly evalSpecDigest: string;
  readonly metric: string;
  readonly direction: 'minimize' | 'maximize';
}

export interface EvaluationCandidate {
  readonly ref: ArtifactPointer;
  readonly attemptId: string;
  readonly envelopeDigest: string;
  /** Digest of the approved generator memory input when present. */
  readonly memoryDigest?: string;
}

/** Checkpoint projection, verified against the immutable report on readback. */
export interface EvaluationEvidence {
  readonly ref: ArtifactPointer;
  readonly attemptId: string;
  readonly candidate: ArtifactPointer;
  readonly candidateAttemptId: string;
  readonly generatorEnvelopeDigest: string;
  readonly evaluator: EvaluationReportPayload['evaluator'];
  readonly evalSpecDigest: string;
  readonly hardPassed: boolean;
  readonly metrics: Readonly<Record<string, number>>;
}

function matches(left: ArtifactPointer, right: ArtifactPointer) {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}

export function assertAttribution(
  candidate: EvaluationCandidate,
  evidence: EvaluationEvidence,
  evalSpecDigest: string,
) {
  if (
    !candidate.attemptId ||
    !candidate.envelopeDigest ||
    !evidence.attemptId ||
    evidence.attemptId === candidate.attemptId ||
    !matches(evidence.candidate, candidate.ref) ||
    evidence.candidateAttemptId !== candidate.attemptId ||
    evidence.generatorEnvelopeDigest !== candidate.envelopeDigest ||
    evidence.evalSpecDigest !== evalSpecDigest ||
    !evidence.evaluator?.id ||
    !Number.isSafeInteger(evidence.evaluator.version) ||
    evidence.evaluator.version < 1 ||
    !evidence.evaluator.envelopeDigest ||
    typeof evidence.hardPassed !== 'boolean' ||
    !evidence.metrics ||
    Array.isArray(evidence.metrics) ||
    typeof evidence.metrics !== 'object' ||
    !Object.values(evidence.metrics).every(Number.isFinite)
  )
    throw new Error('Evaluation attribution mismatch');
}

export function verifyEvaluation(
  candidate: EvaluationCandidate,
  evidence: EvaluationEvidence,
  evalSpecDigest: string,
  report: ArtifactRef,
) {
  assertAttribution(candidate, evidence, evalSpecDigest);
  if (
    !isEvaluationReportArtifact(report) ||
    !matches(report, evidence.ref) ||
    report.producerAttemptId !== evidence.attemptId ||
    report.parents.length !== 1 ||
    !matches(report.parents[0]!, candidate.ref) ||
    computeCanonicalDigest(report.evalReport) !== report.digest ||
    !matches(report.evalReport.candidatePointer, candidate.ref) ||
    report.evalReport.generatorEnvelopeDigest !== candidate.envelopeDigest ||
    report.evalReport.evalSpecDigest !== evalSpecDigest ||
    canonicalJson(report.evalReport.evaluator) !== canonicalJson(evidence.evaluator) ||
    report.evalReport.hardGatePassed !== evidence.hardPassed ||
    (report.evalReport.hardGatePassed && report.evalReport.failureCategory !== undefined) ||
    canonicalJson(report.evalReport.metrics) !== canonicalJson(evidence.metrics)
  )
    throw new Error('Evaluation report does not match committed provenance');
  return report;
}

export function captureEvaluation(
  candidate: EvaluationCandidate,
  evalSpecDigest: string,
  receipt: { attemptId: string; evaluator: EvaluationReportPayload['evaluator'] },
  report: ArtifactRef,
): EvaluationEvidence {
  if (!isEvaluationReportArtifact(report)) throw new Error('Invalid evaluation report');
  const { id, version, digest } = report;
  const evidence: EvaluationEvidence = {
    ref: { id, version, digest },
    attemptId: receipt.attemptId,
    candidate: report.evalReport.candidatePointer,
    candidateAttemptId: candidate.attemptId,
    generatorEnvelopeDigest: candidate.envelopeDigest,
    evaluator: receipt.evaluator,
    evalSpecDigest,
    hardPassed: report.evalReport.hardGatePassed,
    metrics: report.evalReport.metrics,
  };
  verifyEvaluation(candidate, evidence, evalSpecDigest, report);
  return evidence;
}
