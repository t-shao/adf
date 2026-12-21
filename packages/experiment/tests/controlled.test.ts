import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import { expect, it } from 'vitest';
import {
  captureEvaluation,
  type ExperimentArm,
  type ExperimentPlan,
  freezeComparison,
  freezeExperiment,
} from '../src/index.js';

const evaluator = { id: 'quality-cost', version: 2 };
const gate = {
  gateId: 'release',
  evalSpecDigest: digest('workload'),
  objectiveMetric: 'latency',
  direction: 'minimize' as const,
  minImprovement: 2,
  limits: [
    { metric: 'quality', direction: 'at_least' as const, value: 95 },
    { metric: 'cost', direction: 'at_most' as const, value: 5 },
  ],
};
const plan: ExperimentPlan = {
  gate,
  controlsDigest: digest('fixed tools and inputs'),
  changeScope: 'prompt',
  variants: { baseline: digest('original'), proposed: digest('revision') },
  evaluator,
};

function arm(
  side: 'baseline' | 'proposed',
  metrics: Record<string, number>,
  hardPassed = true,
): ExperimentArm {
  const candidate = {
    ref: { id: side, version: 1, digest: digest('same bytes') },
    attemptId: `${side}-generation`,
    envelopeDigest: digest(side),
  };
  const payload = {
    candidatePointer: candidate.ref,
    generatorEnvelopeDigest: candidate.envelopeDigest,
    evaluator: { ...evaluator, envelopeDigest: digest([side, 'evaluation']) },
    evalSpecDigest: gate.evalSpecDigest,
    hardGatePassed: hardPassed,
    metrics,
  };
  const attemptId = `${side}-evaluation`;
  const report: ArtifactRef = {
    kind: 'eval-report',
    id: `${side}-report`,
    version: 1,
    digest: digest(payload),
    parents: [candidate.ref],
    producerAttemptId: attemptId,
    evalReport: payload,
  };
  return {
    experimentDigest: freezeExperiment(plan).experimentDigest,
    variantDigest: plan.variants[side],
    sourceCheckpoint: 'anchor',
    candidate,
    report,
    evaluation: captureEvaluation(
      candidate,
      gate.evalSpecDigest,
      { attemptId, evaluator: payload.evaluator },
      report,
    ),
  };
}
const baseline = arm('baseline', { latency: 12, quality: 95, cost: 4 });
const good = { latency: 10, quality: 95, cost: 5 };
const proposed = arm('proposed', good);

it('checks the same provenance for numeric and workflow gates without declaring a winner', () => {
  const proof = freezeComparison(plan);
  expect(proof.experimentDigest).toBe(digest(['adf-experiment/v1', plan]));
  expect(proof.verify(baseline, proposed)).toEqual({ comparable: true });
  expect(proof.verify(proposed, baseline)).toEqual({
    comparable: false,
    reason: 'binding_mismatch',
  });
  const changed = freezeComparison({
    ...plan,
    gate: { kind: 'workflow', rule: digest('v1'), evalSpecDigest: gate.evalSpecDigest },
  });
  expect(changed.verify(baseline, proposed).comparable).toBe(false);
  const bound = { ...baseline, experimentDigest: changed.experimentDigest };
  const candidate = { ...proposed, experimentDigest: changed.experimentDigest };
  expect(changed.verify(bound, candidate)).toEqual({ comparable: true });
  expect(() =>
    changed.verify(bound, {
      ...candidate,
      evaluation: { ...candidate.evaluation, hardPassed: false },
    }),
  ).toThrow(/provenance/);
});

it('freezes the objective, scope and independent quality and resource limits', () => {
  const mutable = structuredClone(gate);
  const experiment = freezeExperiment({ ...plan, gate: mutable });
  mutable.minImprovement = 100;
  mutable.limits[0]!.value = 200;
  expect(experiment.compare(baseline, proposed)).toMatchObject({
    comparable: true,
    verdict: { decision: 'accept', delta: 2 },
  });
  expect(freezeExperiment({ ...plan, changeScope: 'workflow' }).experimentDigest).not.toBe(
    experiment.experimentDigest,
  );
  expect(() =>
    freezeExperiment({
      ...plan,
      gate: { ...gate, limits: [{ metric: 'cost', direction: 'at_most', value: NaN }] },
    }),
  ).toThrow();
});

it.each([
  [{ ...good, latency: 13 }, true, true, 'insufficient_improvement'],
  [{ ...good, cost: 6 }, true, true, 'metric_limit_failed'],
  [{ ...good, quality: 94 }, true, true, 'metric_limit_failed'],
  [{ latency: 1, quality: 100 }, true, false, 'missing_metric'],
  [{}, false, false, 'proposed_hard_gate_failed'],
] as const)('compares independent observations %j', (metrics, passed, comparable, reasonCode) => {
  expect(freezeExperiment(plan).compare(baseline, arm('proposed', metrics, passed))).toMatchObject({
    comparable,
    verdict: { decision: 'reject', reasonCode },
  });
});

it('rejects switched arms, different checkpoints and changed evidence', () => {
  const { compare } = freezeExperiment(plan);
  for (const patch of [
    { sourceCheckpoint: 'other' },
    { experimentDigest: digest('dev') },
    { variantDigest: baseline.variantDigest },
  ]) {
    expect(compare(baseline, { ...proposed, ...patch })).toMatchObject({
      comparable: false,
      reason: 'binding_mismatch',
    });
  }
  expect(compare(proposed, baseline).comparable).toBe(false);
  expect(
    compare(baseline, {
      ...proposed,
      evaluation: {
        ...proposed.evaluation,
        evaluator: { ...proposed.evaluation.evaluator, version: 3 },
      },
    }),
  ).toMatchObject({ comparable: false, reason: 'eval_spec_mismatch' });
  for (const patch of [
    { digest: digest('forgery') },
    { parents: [baseline.candidate.ref] },
    { producerAttemptId: 'other' },
    { evalReport: { ...proposed.report.evalReport!, summary: 'modified after commit' } },
  ]) {
    expect(() =>
      compare(baseline, { ...proposed, report: { ...proposed.report, ...patch } }),
    ).toThrow(/provenance/);
  }
  expect(() =>
    compare(baseline, {
      ...proposed,
      evaluation: { ...proposed.evaluation, metrics: { latency: 0 } },
    }),
  ).toThrow(/provenance/);
});

it('binds one frozen memory input for both arms and refuses unplanned memory', () => {
  const memoryDigest = digest('development snapshot');
  const experiment = freezeExperiment({ ...plan, memoryDigest });
  const bind = (input: ExperimentArm) => ({
    ...input,
    experimentDigest: experiment.experimentDigest,
    candidate: { ...input.candidate, memoryDigest },
  });
  const before = bind(baseline);
  const after = bind(proposed);
  expect(experiment.experimentDigest).not.toBe(baseline.experimentDigest);
  expect(experiment.compare(before, after)).toMatchObject({
    comparable: true,
    verdict: { decision: 'accept' },
  });
  for (const candidate of [
    proposed.candidate,
    { ...proposed.candidate, memoryDigest: digest('other') },
  ]) {
    expect(experiment.compare(before, { ...after, candidate })).toStrictEqual({
      comparable: false,
      reason: 'binding_mismatch',
    });
  }
  expect(
    freezeExperiment(plan).compare(baseline, { ...proposed, candidate: after.candidate }),
  ).toStrictEqual({
    comparable: false,
    reason: 'binding_mismatch',
  });
  expect(() => freezeExperiment({ ...plan, memoryDigest: 'invalid' })).toThrow();
  expect(() =>
    freezeExperiment({ ...plan, memoryDigest: [memoryDigest] as unknown as string }),
  ).toThrow();
});
