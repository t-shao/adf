import {
  type EvalGateSpec,
  type EvolutionProposal,
  type ExperimentArm,
  type ExperimentPlan,
  freezeComparison,
  freezeExperiment,
  isEvolutionProposal,
} from '@adf/experiment';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { fields, isDigest } from '../feedback/scope.js';
import type { AssetChange, Revision, RsiTarget } from './assets.js';
import { decide, type RuleGate, type WorkflowRule } from './rules.js';

/** The trusted host pins the evaluation input and prepared checkpoint before generating either arm. */
type Gate = EvalGateSpec | RuleGate;
export interface Holdout<Policy extends Gate = EvalGateSpec>
  extends Pick<ExperimentPlan<Policy>, 'controlsDigest' | 'gate' | 'evaluator' | 'memoryDigest'> {
  readonly taskDigest: string;
  readonly sourceCheckpoint: string;
}

export interface HoldoutPair {
  readonly baseline: ExperimentArm;
  readonly proposed: ExperimentArm;
}

export interface HoldoutSource {
  variants(
    target: RsiTarget,
    proposalId: string,
  ): {
    readonly baseline: Revision;
    readonly proposed: Revision;
    readonly tests: readonly FrozenHoldout[];
  };
}

interface Change {
  readonly kind: AssetChange['kind'];
  readonly variants: ExperimentPlan['variants'];
  readonly summary: string;
  readonly evidenceRunIds: readonly string[];
  readonly binding: string;
}

export function ruleGate(tests: readonly { gate: Gate }[]) {
  const policies = tests.map(test => test.gate).filter((gate): gate is RuleGate => 'kind' in gate);
  const first = policies[0];
  if (
    first &&
    (policies.length !== tests.length ||
      policies.some(
        gate =>
          !fields(gate, ['kind', 'rule', 'evalSpecDigest']) ||
          gate.kind !== 'workflow' ||
          !isDigest(gate.rule) ||
          gate.rule !== first.rule,
      ))
  )
    throw new Error('Expected one workflow rule for all cases');
  return first;
}

export function freezeHoldouts(change: Change, cases: readonly Holdout<Gate>[]) {
  const { kind, variants, summary, evidenceRunIds, binding } = change;
  const rule = ruleGate(cases);
  if (
    !summary.trim() ||
    summary.length > 512 ||
    (!rule && !cases.some(({ gate }) => 'minImprovement' in gate && gate.minImprovement > 0))
  )
    throw new Error('RSI requires a short change summary and a positive improvement gate');
  const controls = new Set<string>();
  const samples = new Set<string>();
  return cases.map(test => {
    const { taskDigest, sourceCheckpoint, evaluator, gate, memoryDigest, controlsDigest } = test;
    const key = digest([sourceCheckpoint, controlsDigest]);
    if (
      !isDigest(taskDigest) ||
      samples.has(taskDigest) ||
      !isDigest(controlsDigest) ||
      !sourceCheckpoint.trim() ||
      controls.has(key) ||
      ('requireBaselineHardGatePass' in gate && gate.requireBaselineHardGatePass === false)
    )
      throw new Error('Invalid or repeated holdout case');
    controls.add(key);
    samples.add(taskDigest);
    const proposal: EvolutionProposal = {
      proposalId: digest([binding, test]),
      baselineBundleDigest: variants.baseline,
      proposedBundleDigest: variants.proposed,
      targetChangeSummary: summary,
      evidenceRunIds,
      evalSpecDigest: gate.evalSpecDigest,
    };
    if (!isEvolutionProposal(proposal)) throw new Error('Invalid evolution proposal');
    const plan: ExperimentPlan<Gate> = {
      variants,
      evaluator,
      gate,
      controlsDigest: digest([controlsDigest, proposal]),
      changeScope: kind,
      ...(memoryDigest === undefined ? {} : { memoryDigest }),
    };
    return {
      taskDigest,
      sourceCheckpoint,
      proposal,
      plan,
      experimentDigest: ('kind' in gate
        ? freezeComparison(plan)
        : freezeExperiment({ ...plan, gate })
      ).experimentDigest,
    };
  });
}

export type FrozenHoldout = ReturnType<typeof freezeHoldouts>[number];

/** Never accept a caller-provided verdict. Verify provenance and both gates for every frozen pair. */
export function compareHoldouts(
  tests: readonly FrozenHoldout[],
  pairs: readonly HoldoutPair[],
  rule: boolean,
) {
  if (!tests.length || tests.length !== pairs.length)
    throw new Error('Incomplete RSI holdout evidence');
  const attempts = new Set<string>();
  const reports = new Set<string>();
  return tests.map(({ plan, sourceCheckpoint, experimentDigest }, index) => {
    const { baseline, proposed } = pairs[index]!;
    for (const arm of [baseline, proposed]) {
      if (arm.sourceCheckpoint !== sourceCheckpoint || reports.has(arm.report.digest))
        throw new Error('Wrong checkpoint or reused holdout report');
      reports.add(arm.report.digest);
      for (const attempt of [arm.candidate.attemptId, arm.evaluation.attemptId]) {
        if (attempts.has(attempt)) throw new Error('Reused holdout attempt');
        attempts.add(attempt);
      }
    }
    const record = {
      experimentDigest,
      baseline: { report: baseline.evaluation.ref, attemptId: baseline.evaluation.attemptId },
      proposed: { report: proposed.evaluation.ref, attemptId: proposed.evaluation.attemptId },
      proof: digest([baseline, proposed]),
    };
    const { gate } = plan;
    if ('kind' in gate) {
      const frozen = freezeComparison(plan);
      if (
        !rule ||
        frozen.experimentDigest !== experimentDigest ||
        !frozen.verify(baseline, proposed).comparable
      )
        throw new Error('Holdout does not match the frozen RSI experiment');
      return { ...record, decision: 'reject' as const, reason: 'pending_rule' };
    }
    const result = freezeExperiment({ ...plan, gate }).compare(baseline, proposed);
    if (rule || !('verdict' in result) || !result.verdict)
      throw new Error('Holdout does not match the frozen RSI experiment');
    return { ...record, decision: result.verdict.decision, reason: result.verdict.reasonCode };
  });
}

export function evaluateHoldouts(
  tests: readonly FrozenHoldout[],
  pairs: readonly HoldoutPair[],
  rule?: WorkflowRule,
) {
  const records = compareHoldouts(tests, pairs, Boolean(rule));
  if (!rule) return records;
  const decision = decide(rule, pairs);
  return records.map(record => ({ ...record, ...decision }));
}

/** Summarize already verified pairs for the owner. No case, report, or raw score leaves the gate. */
export function holdoutImpact(tests: readonly FrozenHoldout[], pairs: readonly HoldoutPair[]) {
  let baselinePassed = 0;
  let proposedPassed = 0;
  let improved = 0;
  let tied = 0;
  let regressed = 0;
  let measured = 0;
  let mean = 0;
  for (const [index, { baseline, proposed }] of pairs.entries()) {
    const left = baseline.evaluation;
    const right = proposed.evaluation;
    if (left.hardPassed) baselinePassed++;
    if (right.hardPassed) proposedPassed++;
    const { gate } = tests[index]!.plan;
    if ('kind' in gate || !left.hardPassed || !right.hardPassed) continue;
    const before = left.metrics[gate.objectiveMetric];
    const after = right.metrics[gate.objectiveMetric];
    if (
      typeof before !== 'number' ||
      typeof after !== 'number' ||
      !Number.isFinite(before) ||
      !Number.isFinite(after)
    )
      continue;
    const delta = gate.direction === 'minimize' ? before - after : after - before;
    if (delta > 0) improved++;
    else if (delta < 0) regressed++;
    else tied++;
    if (before === 0) continue;
    const gain = delta / Math.abs(before);
    if (!Number.isFinite(gain)) continue;
    measured++;
    mean = mean * ((measured - 1) / measured) + gain / measured;
  }
  return {
    baselinePassed,
    proposedPassed,
    ...(improved + tied + regressed > 0
      ? {
          changes: {
            improved,
            tied,
            regressed,
            measured,
            meanGain: measured && Number.isFinite(mean) ? mean : null,
          },
        }
      : {}),
  };
}
