import type { ArtifactRef } from '@adf/kernel';
import { computeGraphDigest, initFork } from '@adf/kernel';
import { describe, expect, test } from 'vitest';
import { searchTemplate } from '../../../fixtures/scenarios/benchmarks.js';
import { Driver } from '../../../fixtures/scenarios/driver.js';
import { runSearch } from '../../../fixtures/scenarios/search.js';
import { artifact, now, report } from '../../../fixtures/templates/kernel.js';
import {
  type EvalGateSpec,
  type EvolutionProposal,
  evaluateEvalGate,
  isEvalGateSpec,
  isEvolutionProposal,
} from '../src/index.js';

const loop = (driver: Driver, nodeId = 'search') =>
  Object.values(driver.facts.loopActivations).find(loop => loop.nodeId === nodeId)!;
const evalSpec: EvalGateSpec = {
  gateId: 'rsi',
  evalSpecDigest: 'fixed-eval',
  objectiveMetric: 'score',
  direction: 'maximize',
  minImprovement: 0.1,
};

describe('Evaluation and workflow experiment', () => {
  test('M-B: baseline preparation, RSI verdicts and nested fork with new graph digests', () => {
    const opts = { baseline: true, prepare: true, router: true, budget: 2 };
    const template = searchTemplate(opts);
    const driver = new Driver(template.bundle);
    const prep = driver.compile();
    const base = artifact('B0', prep.id);
    const baselineReport = report('R0', base, prep, prep, 1);
    driver.success({ baseline: base, baselineReport }, 'ok', prep);
    const alternative = searchTemplate({ ...opts, changeGenerator: true });
    const proposal: EvolutionProposal = {
      proposalId: 'p1',
      baselineBundleDigest: template.bundle.bundleDigest,
      proposedBundleDigest: alternative.bundle.bundleDigest,
      targetChangeSummary: 'Prompt and memories',
      evidenceRunIds: ['run'],
      evalSpecDigest: 'fixed-eval',
    };
    const fork = initFork(
      {
        newRunId: 'proposal',
        sourceEvents: driver.events,
        checkpointId: driver.checkpoint('prepare').checkpointId,
        draftBundle: alternative.bundle,
        proposalId: proposal.proposalId,
      },
      now,
    );
    expect(fork.outcome.accepted).toBe(true);
    const improvedRun = Driver.restore(fork);
    expect(improvedRun.facts.baseline.forkOrigin?.proposalId).toBe('p1');
    expect(improvedRun.onlyIntent('compile')).toMatchObject({
      config: { promptRef: { id: 'edited', version: 2 }, memories: [{ id: 'new', version: 1 }] },
    });
    runSearch(improvedRun, 1, 1.3, true, { router: true });
    runSearch(improvedRun, 2, 1.2, true, { router: true });
    improvedRun.success();
    expect(
      evaluateEvalGate(evalSpec, baselineReport, improvedRun.outputs().bestReport!).decision,
    ).toBe('accept');
    const regressed = Driver.restore(
      initFork(
        {
          newRunId: 'regressed',
          sourceEvents: driver.events,
          checkpointId: driver.checkpoint('prepare').checkpointId,
          draftBundle: alternative.bundle,
          proposalId: 'p2',
        },
        now,
      ),
    );
    const regressedWinner = runSearch(regressed, 1, 1.05, true, { router: true });
    runSearch(regressed, 2, 1.02, true, { router: true });
    regressed.success();
    expect(regressed.outputs().bestReport).toStrictEqual(regressedWinner.report);
    expect(regressed.outputs().bestReport).not.toStrictEqual(baselineReport);
    expect(
      evaluateEvalGate(evalSpec, baselineReport, regressed.outputs().bestReport!),
    ).toMatchObject({
      decision: 'reject',
      reasonCode: 'insufficient_improvement',
      baselineScore: 1,
      proposedScore: 1.05,
    });
    const generatorAttempt = driver.compile();
    const candidate = artifact('C1', generatorAttempt.id);
    driver.success({ candidate }, 'ok', generatorAttempt);
    const draft = searchTemplate({ ...opts, changeRouter: true });
    expect(draft.bundle.entry).not.toBe(template.bundle.entry);
    expect(computeGraphDigest(draft.body)).not.toBe(computeGraphDigest(template.body));
    const result = driver.fork(draft.bundle, 'G');
    expect(result.outcome.accepted).toBe(true);
    const child = Driver.restore(result);
    expect(loop(child).candidates[0]).toMatchObject({
      iteration: 0,
      candidateRef: base,
      recordedSourceRunId: 'run',
    });
    expect(loop(child).startedIterations).toBe(1);
    const evaluatorAttempt = child.compile();
    child.success(
      { report: report('fork-R1', candidate, generatorAttempt, evaluatorAttempt, 1.1) },
      'ok',
      evaluatorAttempt,
    );
    expect(child.attempt('C').runner.id).toBe('builtin:router');
    expect(child.onlyIntent('compile')).toMatchObject({ config: { changed: true } });
    expect(driver.attempt('E').status).toBe('pending_compile');
    const original = driver.compile();
    driver.success(
      { report: report('original-R1', candidate, generatorAttempt, original, 1.2) },
      'ok',
      original,
    );
    expect(driver.onlyIntent('compile')).toMatchObject({ config: { changed: false } });
    driver.success({}, 'ok', driver.attempt('C'));
    runSearch(driver, 2, 1.4, true, { router: true });
    driver.success();
    expect(driver.facts.status).toBe('completed');
  });
  test('T-03: EvalGate all seven reason codes and priority', () => {
    const candidate = artifact('C');
    const secondRef = report('b', candidate, null, null, 1);
    const proposed = report('p', candidate, null, null, 2);
    const verdict = (baseline: ArtifactRef, proposed: ArtifactRef) =>
      evaluateEvalGate(evalSpec, baseline, proposed).reasonCode;
    expect(verdict(candidate, proposed)).toBe('invalid_report');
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
