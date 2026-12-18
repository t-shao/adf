import type { ArtifactRef } from '@adf/kernel';
import { describe, expect, test } from 'vitest';
import { artifact, report } from '../../../fixtures/templates/kernel.js';
import {
  type EvalGateSpec,
  evaluateEvalGate,
  isEvalGateSpec,
  isEvolutionProposal,
} from '../src/index.js';

const evalSpec: EvalGateSpec = {
  gateId: 'rsi',
  evalSpecDigest: 'fixed-eval',
  objectiveMetric: 'score',
  direction: 'maximize',
  minImprovement: 0.1,
};

describe('Evaluation and workflow experiment', () => {
  test('T-03: EvalGate reason codes and priority', () => {
    const candidate = artifact('C');
    const secondRef = report('b', candidate, null, null, 1);
    const proposed = report('p', candidate, null, null, 2);
    const verdict = (baseline: ArtifactRef, proposed: ArtifactRef) =>
      evaluateEvalGate(evalSpec, baseline, proposed).reasonCode;
    expect(verdict(candidate, proposed)).toBe('invalid_report');
    const evaluator = proposed.evalReport!.evaluator;
    for (const changed of [{ id: 'other' }, { version: evaluator.version + 1 }]) {
      const different = report('p', candidate, null, null, 2, true, {
        evaluator: { ...evaluator, ...changed },
      });
      expect(verdict(secondRef, different)).toBe('eval_spec_mismatch');
    }
    expect(
      verdict(
        secondRef,
        report('p', candidate, null, null, 2, false, { evalSpecDigest: 'changed' }),
      ),
    ).toBe('eval_spec_mismatch');
    expect(
      verdict(
        report('b', candidate, null, null, 1, false),
        report('p', candidate, null, null, 2, false),
      ),
    ).toBe('baseline_hard_gate_failed');
    expect(verdict(secondRef, report('p', candidate, null, null, 2, false))).toBe(
      'proposed_hard_gate_failed',
    );
    expect(verdict(secondRef, report('p', candidate, null, null, 2, true, { metrics: {} }))).toBe(
      'missing_metric',
    );
    expect(verdict(secondRef, report('p', candidate, null, null, 0.9))).toBe(
      'insufficient_improvement',
    );
    expect(verdict(secondRef, proposed)).toBe('improved');
    expect(
      evaluateEvalGate({ ...evalSpec, direction: 'minimize' }, proposed, secondRef),
    ).toMatchObject({
      decision: 'accept',
      delta: 1,
    });
  });
  test.each(['maximize', 'minimize'] as const)(
    'finite extremes with %s remain losslessly serializable',
    direction => {
      const candidate = artifact('candidate');
      const low = report('low', candidate, null, null, -Number.MAX_VALUE);
      const high = report('high', candidate, null, null, Number.MAX_VALUE);
      const spec: EvalGateSpec = {
        gateId: 'gate',
        evalSpecDigest: 'fixed-eval',
        objectiveMetric: 'score',
        direction,
        minImprovement: Number.MAX_VALUE,
      };
      const args = direction === 'maximize' ? ([low, high] as const) : ([high, low] as const);
      const improved = evaluateEvalGate(spec, ...args);
      expect(improved).toMatchObject({ decision: 'accept', reasonCode: 'improved' });
      expect(improved).not.toHaveProperty('delta');
      expect(JSON.parse(JSON.stringify(improved))).toStrictEqual(improved);
      const regressed = evaluateEvalGate(spec, args[1], args[0]);
      expect(regressed).toMatchObject({
        decision: 'reject',
        reasonCode: 'insufficient_improvement',
      });
      expect(regressed).not.toHaveProperty('delta');
      expect(JSON.parse(JSON.stringify(regressed))).toStrictEqual(regressed);
    },
  );
  test.each([-1, NaN, Infinity, -Infinity])(
    'invalid threshold %s rejects before comparing',
    minImprovement => {
      const candidate = artifact('candidate');
      const baseline = report('baseline', candidate, null, null, 1);
      const proposed = report('proposed', candidate, null, null, 0.5);
      const spec = { ...evalSpec, minImprovement };
      expect(isEvalGateSpec(spec)).toBe(false);
      expect(() => evaluateEvalGate(spec, baseline, proposed)).toThrow(TypeError);
    },
  );
  test.each([
    { direction: 'sideways' },
    { gateId: '' },
    { objectiveMetric: '' },
    { evalSpecDigest: '' },
    { evalSpecDigest: 42 },
    { requireBaselineHardGatePass: 'true' },
    { minImprovement: '0' },
  ])('invalid specification %j', overrides => {
    const spec = { ...evalSpec, ...overrides };
    expect(isEvalGateSpec(spec)).toBe(false);
    const candidate = artifact('candidate');
    const baseline = report('baseline', candidate, null, null, 1);
    expect(() => evaluateEvalGate(spec as EvalGateSpec, baseline, baseline)).toThrow(TypeError);
  });
  test('zero threshold permits a tie', () => {
    const candidate = artifact('candidate');
    const baseline = report('baseline', candidate, null, null, 1);
    const spec = { ...evalSpec, minImprovement: 0 };
    expect(isEvalGateSpec(spec)).toBe(true);
    expect(evaluateEvalGate(spec, baseline, baseline)).toMatchObject({
      decision: 'accept',
      delta: 0,
    });
  });
  test('proposal guard accepts valid wire shape and rejects malformed fields', () => {
    const digest = 'a'.repeat(64);
    const proposal = {
      proposalId: 'p',
      targetChangeSummary: 'prompt',
      evidenceRunIds: ['r'],
      baselineBundleDigest: digest,
      proposedBundleDigest: digest,
      evalSpecDigest: digest,
    };
    expect(isEvolutionProposal(proposal)).toBe(true);
    for (const overrides of [
      { proposalId: '' },
      { evidenceRunIds: [''] },
      { evalSpecDigest: 'fixed-eval' },
      { targetChangeSummary: 1 },
    ]) {
      expect(isEvolutionProposal({ ...proposal, ...overrides })).toBe(false);
    }
  });
});
