import {
  type EvolutionProposal,
  type ExperimentArm,
  type ExperimentPlan,
  freezeExperiment,
  isEvolutionProposal,
} from '@adf/experiment';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { isDigest } from '../feedback/scope.js';
import type { AssetChange, Revision, RsiTarget } from './assets.js';

/** The trusted host pins the evaluation input and prepared checkpoint before generating either arm. */
export interface Holdout
  extends Pick<ExperimentPlan, 'controlsDigest' | 'gate' | 'evaluator' | 'memoryDigest'> {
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

export function freezeHoldouts(change: Change, cases: readonly Holdout[]) {
  const { kind, variants, summary, evidenceRunIds, binding } = change;
  if (!summary.trim() || summary.length > 512 || !cases.some(test => test.gate.minImprovement > 0))
    throw new Error('RSI requires a short change summary and a positive improvement gate');
  const controls = new Set<string>();
  return cases.map(test => {
    const { taskDigest, sourceCheckpoint, evaluator, gate, memoryDigest, controlsDigest } = test;
    const key = digest([sourceCheckpoint, controlsDigest]);
    if (
      !isDigest(taskDigest) ||
      !isDigest(controlsDigest) ||
      !sourceCheckpoint.trim() ||
      controls.has(key) ||
      gate.requireBaselineHardGatePass === false
    )
      throw new Error('Invalid or repeated holdout case');
    controls.add(key);
    const proposal: EvolutionProposal = {
      proposalId: digest([binding, test]),
      baselineBundleDigest: variants.baseline,
      proposedBundleDigest: variants.proposed,
      targetChangeSummary: summary,
      evidenceRunIds,
      evalSpecDigest: gate.evalSpecDigest,
    };
    if (!isEvolutionProposal(proposal)) throw new Error('Invalid evolution proposal');
    const plan: ExperimentPlan = {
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
      experimentDigest: freezeExperiment(plan).experimentDigest,
    };
  });
}

export type FrozenHoldout = ReturnType<typeof freezeHoldouts>[number];

/** Never accept a caller-provided verdict. Verify provenance and both gates for every frozen pair. */
export function evaluateHoldouts(tests: readonly FrozenHoldout[], pairs: readonly HoldoutPair[]) {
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
    const result = freezeExperiment(plan).compare(baseline, proposed);
    if (!result.verdict) throw new Error('Holdout does not match the frozen RSI experiment');
    return {
      experimentDigest,
      baseline: { report: baseline.evaluation.ref, attemptId: baseline.evaluation.attemptId },
      proposed: { report: proposed.evaluation.ref, attemptId: proposed.evaluation.attemptId },
      proof: digest([baseline, proposed]),
      decision: result.verdict.decision,
      reason: result.verdict.reasonCode,
    };
  });
}
