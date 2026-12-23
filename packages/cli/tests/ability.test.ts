import { expect, it, vi } from 'vitest';
import { analyze, type Observation } from '../src/analysis/ability.js';
import { baseView } from '../src/analysis/model.js';

const view = { ...baseView, groupBy: ['metadata.task'], compareBy: 'metadata.version' };
const noHistory = async () => undefined;
function observation(task: number, version = 'first', phase = 'budget_exhausted'): Observation {
  return {
    run: {
      id: String(task),
      title: '',
      workflow: 'custom-evaluator',
      delivery: phase === 'budget_exhausted' ? 'delivered' : 'failed',
      phase,
      reproducible: true,
      iteration: 2,
      score: 5,
      metadata: { task, version },
    },
    conditions: 'fixed',
    objective: { metric: 'instructions', direction: 'minimize' },
    launches: { agents: 2, processes: 6 },
  };
}
it('uses pre-guidance delivery, counts interventions even after a pass and never promotes successful retries', async () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    observation(i, 'first', i >= 8 ? 'no_valid_candidate' : 'budget_exhausted'),
  );
  rows[4]!.advice = [{ state: 'undelivered' }];
  rows[5]!.advice = [{ state: 'entered', call: 2 }];
  rows[6]!.advice = [{ state: 'entered', call: 1 }];
  rows[7]!.advice = [
    { state: 'entered', call: 2 },
    { state: 'entered', call: 1 },
  ];
  const branch = observation(9);
  branch.run.origin = { parent: '9', round: 1, mode: 'state', offset: 1 };
  const before = vi.fn(async () => ({ qualified: true, score: 8 }));
  const report = await analyze(
    [branch, ...rows, observation(9)],
    { ...view, filters: { outcome: 'delivered' } },
    before,
  );
  expect(report).toMatchObject({
    tasks: 10,
    ignoredFilters: ['outcome'],
    groups: [
      {
        completed: 10,
        autonomous: 6,
        delivered: 8,
        guided: 3,
        autonomousRate: 0.6,
        deliveryRate: 0.8,
        interventionRate: 0.3,
        first: { runs: 10, rounds: 20, agents: 20, processes: 60 },
        retries: { runs: 1 },
        branches: { runs: 1, rounds: 2, agents: 2, processes: 6 },
      },
    ],
  });
  expect(before).toHaveBeenCalledExactlyOnceWith('5', 2);
});
it('pairs only comparable first attempts, preserving failed samples and using earlier measured scores', async () => {
  const baseline = Array.from({ length: 7 }, (_, i) => observation(i));
  const next = Array.from({ length: 6 }, (_, i) => observation(i, 'next'));
  baseline[0]!.advice = [{ state: 'entered', call: 2 }];
  baseline[1] = observation(1, 'first', 'no_valid_candidate');
  next[2]!.conditions = 'different-budget';
  next[3]!.run.phase = 'waiting_approval';
  next[4]!.run.reproducible = false;
  baseline[5]!.run.score = 0;
  const rows = [...baseline, ...next, observation(1), observation(2, 'next')];
  const report = await analyze(rows, view, async () => ({ qualified: true, score: 10 }));
  expect(report.comparison).toMatchObject({
    paired: 3,
    measured: 1,
    meanGain: 0.5,
    baseline: { completed: 3, autonomous: 2, delivered: 2, guided: 1 },
    proposed: { completed: 3, autonomous: 3, delivered: 3 },
    excluded: { missing: 1, different: 1, unfinished: 1, unverified: 1 },
  });
  expect(report.comparison?.samples).toHaveLength(6);
  expect(report.comparison?.samples[0]).toStrictEqual({
    baseline: { id: '0', score: 10 },
    proposed: { id: '0', score: 5 },
    status: 'paired',
  });
  expect(report.comparison?.samples[1]?.baseline).toStrictEqual({ id: '1' });
  expect(report.comparison?.samples[2]).toStrictEqual({
    baseline: { id: '2', score: 5 },
    proposed: { id: '2', score: 5 },
    status: 'different',
  });
  expect(report.comparison?.samples[3]?.status).toBe('unfinished');
  expect(
    (await analyze(rows, view, async () => ({ qualified: true, score: 10 }), ['next', 'first']))
      .comparison,
    // The previous zero denominator becomes a valid proposed score in reverse.
  ).toMatchObject({ measured: 2, meanGain: 0 });
});
it('bounds example pairs independently from the full first-attempt statistics', async () => {
  const rows = Array.from({ length: 51 }, (_, task) => [
    observation(task),
    observation(task, 'next'),
  ]).flat();
  const { comparison } = await analyze(rows, view, noHistory);
  expect(comparison?.samples).toHaveLength(40);
  expect(comparison?.samples.at(-1)?.baseline.id).toBe('39');
  expect(comparison).toMatchObject({ paired: 51, measured: 51, meanGain: 0 });
});

it('shows unknown data and empty denominators explicitly, validating scope and variant choices', async () => {
  const uncertain = observation(1);
  uncertain.advice = [{ state: 'uncertain', call: 1 }];
  const broken = observation(2);
  broken.advice = [{ state: 'entered', call: 2 }];
  const missing = observation(3);
  missing.run.metadata = {};
  const report = await analyze(
    [uncertain, broken, missing, observation(1, 'next')],
    view,
    noHistory,
  );
  expect(report.unidentified).toBe(1);
  expect(report.groups[0]).toMatchObject({ completed: 0, autonomousRate: null, unverified: 2 });
  expect(report.comparison).toMatchObject({ paired: 0, meanGain: null });
  for (const invalid of [
    { groupBy: [] },
    { groupBy: ['phase'] },
    { compareBy: 'outcome' },
    { compareBy: 'metadata.task' },
  ])
    await expect(analyze([], { ...view, ...invalid }, noHistory)).rejects.toThrow(/identity/);
  for (const pair of [['first', 'first'], ['first', 'unknown'], ['first'], {}])
    await expect(analyze([uncertain], view, noHistory, pair)).rejects.toThrow(/comparison/);
});

it('uses receipt outcomes independently of workflow names and pairs only like objectives', async () => {
  const baseline = [observation(1), observation(2), observation(3)];
  const next = [observation(1, 'next'), observation(2, 'next'), observation(3, 'next')];
  baseline[0]!.run.delivery = 'failed';
  next[1]!.objective = { metric: 'instructions', direction: 'maximize' };
  delete next[2]!.objective;
  const result = await analyze([...baseline, ...next], view, noHistory);
  expect(result.comparison).toMatchObject({
    paired: 1,
    measured: 0,
    meanGain: null,
    excluded: { different: 2 },
    baseline: { completed: 1, delivered: 0 },
    proposed: { completed: 1, delivered: 1 },
  });
});

it('names different comparison conditions without returning their fingerprints or changing eligibility', async () => {
  const baseline = observation(1);
  const proposed = observation(1, 'next');
  baseline.factors = {
    input: 'source',
    setup: 'budget',
    policy: 'prior',
    memory: null,
    runners: 'same',
  };
  proposed.conditions = 'different';
  proposed.factors = { ...baseline.factors, policy: 'private-rule', memory: 'private-catalog' };
  const report = await analyze([baseline, proposed], view, noHistory);
  expect(report.comparison).toMatchObject({
    paired: 0,
    measured: 0,
    meanGain: null,
    samples: [{ status: 'different', differences: ['policy', 'memory'] }],
  });
  expect(JSON.stringify(report)).not.toContain('private-');
});
