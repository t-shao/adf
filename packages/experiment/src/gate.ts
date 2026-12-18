import { type ArtifactRef, isEvaluationReportArtifact } from '@adf/kernel';
import type { EvalGateSpec, EvalGateVerdict, EvolutionProposal } from './types.js';

export type { EvalGateSpec, EvalGateVerdict, EvolutionProposal } from './types.js';

const digestPattern = /^[0-9a-f]{64}$/;

export function isEvalGateSpec(value: unknown): value is EvalGateSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const spec = value as Partial<EvalGateSpec>;
  return (
    typeof spec.gateId === 'string' &&
    spec.gateId.length > 0 &&
    typeof spec.evalSpecDigest === 'string' &&
    spec.evalSpecDigest.length > 0 &&
    typeof spec.objectiveMetric === 'string' &&
    spec.objectiveMetric.length > 0 &&
    (spec.direction === 'maximize' || spec.direction === 'minimize') &&
    typeof spec.minImprovement === 'number' &&
    Number.isFinite(spec.minImprovement) &&
    spec.minImprovement >= 0 &&
    (spec.limits === undefined ||
      (Array.isArray(spec.limits) &&
        Array.from(spec.limits).every(
          limit =>
            limit &&
            typeof limit.metric === 'string' &&
            limit.metric.trim().length > 0 &&
            (limit.direction === 'at_least' || limit.direction === 'at_most') &&
            Number.isFinite(limit.value),
        ))) &&
    (spec.requireBaselineHardGatePass === undefined ||
      typeof spec.requireBaselineHardGatePass === 'boolean')
  );
}

export function isEvolutionProposal(value: unknown): value is EvolutionProposal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proposal = value as Partial<EvolutionProposal>;
  return (
    typeof proposal.proposalId === 'string' &&
    proposal.proposalId.length > 0 &&
    typeof proposal.targetChangeSummary === 'string' &&
    Array.isArray(proposal.evidenceRunIds) &&
    proposal.evidenceRunIds.every(id => typeof id === 'string' && id.length > 0) &&
    [proposal.baselineBundleDigest, proposal.proposedBundleDigest, proposal.evalSpecDigest].every(
      digest => typeof digest === 'string' && digestPattern.test(digest),
    )
  );
}

export function evaluateEvalGate(
  spec: EvalGateSpec,
  baselineReport: ArtifactRef,
  proposedReport: ArtifactRef,
): EvalGateVerdict {
  if (!isEvalGateSpec(spec)) {
    throw new TypeError('Invalid evaluation gate specification');
  }
  const reject = (reasonCode: EvalGateVerdict['reasonCode']): EvalGateVerdict => ({
    gateId: spec.gateId,
    decision: 'reject',
    reasonCode,
    message: reasonCode,
  });
  if (!isEvaluationReportArtifact(baselineReport) || !isEvaluationReportArtifact(proposedReport)) {
    return reject('invalid_report');
  }
  const baselinePayload = baselineReport.evalReport;
  const proposedPayload = proposedReport.evalReport;
  if (
    baselinePayload.evaluator.id !== proposedPayload.evaluator.id ||
    baselinePayload.evaluator.version !== proposedPayload.evaluator.version ||
    baselinePayload.evalSpecDigest !== spec.evalSpecDigest ||
    proposedPayload.evalSpecDigest !== spec.evalSpecDigest
  ) {
    return reject('eval_spec_mismatch');
  }
  if ((spec.requireBaselineHardGatePass ?? true) && !baselinePayload.hardGatePassed) {
    return reject('baseline_hard_gate_failed');
  }
  if (!proposedPayload.hardGatePassed) {
    return reject('proposed_hard_gate_failed');
  }
  const baselineScore = Object.hasOwn(baselinePayload.metrics, spec.objectiveMetric)
    ? baselinePayload.metrics[spec.objectiveMetric]
    : undefined;
  const proposedScore = Object.hasOwn(proposedPayload.metrics, spec.objectiveMetric)
    ? proposedPayload.metrics[spec.objectiveMetric]
    : undefined;
  if (
    baselineScore === undefined ||
    proposedScore === undefined ||
    !Number.isFinite(baselineScore) ||
    !Number.isFinite(proposedScore)
  ) {
    return reject('missing_metric');
  }
  for (const limit of spec.limits ?? []) {
    const value = proposedPayload.metrics[limit.metric];
    if (
      !Object.hasOwn(proposedPayload.metrics, limit.metric) ||
      value === undefined ||
      !Number.isFinite(value)
    )
      return reject('missing_metric');
    if (limit.direction === 'at_least' ? value < limit.value : value > limit.value)
      return reject('metric_limit_failed');
  }
  const delta =
    spec.direction === 'maximize' ? proposedScore - baselineScore : baselineScore - proposedScore;
  const improved = delta >= spec.minImprovement;
  const reasonCode = improved ? 'improved' : 'insufficient_improvement';
  return {
    gateId: spec.gateId,
    decision: improved ? 'accept' : 'reject',
    reasonCode,
    baselineScore: Object.is(baselineScore, -0) ? 0 : baselineScore,
    proposedScore: Object.is(proposedScore, -0) ? 0 : proposedScore,
    // The comparison above remains valid on overflow for any finite minimum
    // improvement. Omit an unrepresentable delta from the serialized verdict.
    ...(Number.isFinite(delta) ? { delta: Object.is(delta, -0) ? 0 : delta } : {}),
    message: reasonCode,
  };
}
