import { type ArtifactRef, computeCanonicalDigest, normalizeJsonValue } from '@adf/kernel';
import { type EvaluationCandidate, type EvaluationEvidence, verifyEvaluation } from './evidence.js';
import { type EvalGateSpec, evaluateEvalGate, isEvalGateSpec } from './gate.js';

export interface ExperimentPlan<Gate extends { readonly evalSpecDigest: string } = EvalGateSpec> {
  readonly controlsDigest: string;
  readonly memoryDigest?: string;
  readonly changeScope: string;
  readonly variants: { readonly baseline: string; readonly proposed: string };
  readonly evaluator: { readonly id: string; readonly version: number };
  readonly gate: Gate;
}

export interface ExperimentArm {
  readonly experimentDigest: string;
  readonly variantDigest: string;
  readonly sourceCheckpoint: string;
  readonly candidate: EvaluationCandidate;
  readonly evaluation: EvaluationEvidence;
  readonly report: ArtifactRef;
}

/** Trusted host binds each arm to the frozen plan and its shared starting point.
 * Comparison never invokes an evaluator or an optimizer. */
export function freezeComparison<Gate extends { readonly evalSpecDigest: string }>(
  input: ExperimentPlan<Gate>,
) {
  const plan = normalizeJsonValue(input);
  const { gate, evaluator, variants } = plan;
  if (
    !plan.changeScope.trim() ||
    !evaluator.id.trim() ||
    !Number.isSafeInteger(evaluator.version) ||
    evaluator.version < 1 ||
    ![
      plan.controlsDigest,
      gate.evalSpecDigest,
      variants.baseline,
      variants.proposed,
      ...(plan.memoryDigest === undefined ? [] : [plan.memoryDigest]),
    ].every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) ||
    variants.baseline === variants.proposed
  )
    throw new TypeError('Invalid controlled experiment');
  const experimentDigest = computeCanonicalDigest(['adf-experiment/v1', plan]);

  function verify(baseline: ExperimentArm, proposed: ExperimentArm) {
    if (
      !baseline.sourceCheckpoint ||
      baseline.sourceCheckpoint !== proposed.sourceCheckpoint ||
      baseline.experimentDigest !== experimentDigest ||
      proposed.experimentDigest !== experimentDigest ||
      baseline.variantDigest !== variants.baseline ||
      proposed.variantDigest !== variants.proposed ||
      baseline.candidate.memoryDigest !== plan.memoryDigest ||
      proposed.candidate.memoryDigest !== plan.memoryDigest ||
      baseline.evaluation.attemptId === proposed.evaluation.attemptId ||
      baseline.candidate.attemptId === proposed.candidate.attemptId
    )
      return { comparable: false as const, reason: 'binding_mismatch' as const };
    for (const arm of [baseline, proposed]) {
      const measured = arm.evaluation.evaluator;
      if (
        measured.id !== evaluator.id ||
        measured.version !== evaluator.version ||
        arm.evaluation.evalSpecDigest !== gate.evalSpecDigest
      )
        return { comparable: false as const, reason: 'eval_spec_mismatch' as const };
      verifyEvaluation(arm.candidate, arm.evaluation, gate.evalSpecDigest, arm.report);
    }
    return { comparable: true as const };
  }
  return { experimentDigest, verify };
}

/** Preserve the v1 numeric gate and its exact digest and verdict semantics. */
export function freezeExperiment(input: ExperimentPlan) {
  const plan = normalizeJsonValue(input);
  if (!isEvalGateSpec(plan.gate)) throw new TypeError('Invalid controlled experiment');
  const { experimentDigest, verify } = freezeComparison(plan);
  function compare(baseline: ExperimentArm, proposed: ExperimentArm) {
    const binding = verify(baseline, proposed);
    if (!binding.comparable) return { comparable: false as const, reason: binding.reason };
    const verdict = evaluateEvalGate(plan.gate, baseline.report, proposed.report);
    switch (verdict.reasonCode) {
      case 'baseline_hard_gate_failed':
      case 'proposed_hard_gate_failed':
        return { comparable: false as const, reason: 'hard_gate_failed' as const, verdict };
      case 'missing_metric':
      case 'invalid_report':
      case 'eval_spec_mismatch':
        return { comparable: false as const, reason: verdict.reasonCode, verdict };
      default:
        return { comparable: true as const, verdict };
    }
  }
  return { experimentDigest, compare };
}
