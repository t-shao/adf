import { expect, it } from 'vitest';
import { baseView, type Facts, field, group, query } from '../src/analysis/model.js';
import { readView } from '../src/analysis/views.js';
import { description } from '../src/web/ui/language.js';

const view = readView({
  ...baseView,
  groupBy: ['metadata.domain', 'metadata.job.id'],
  compareBy: 'metadata.revision',
  columns: ['outcome', 'metrics.slow.path', 'usage.rounds'],
  sort: { field: 'metrics.slow.path', direction: 'asc' },
  chart: { metric: 'metrics.slow.path', type: 'dot' },
});
const matched = {
  title: 'test',
  workflow: 'compiler-opt',
  phase: 'verified',
  iteration: 2,
  metadata: { domain: 'library', job: { id: 0 }, revision: 'beta' },
  metrics: { 'slow.path': 5 },
};

it('preserves missing, zero and nonnumeric results, without treating absent task IDs as a group', () => {
  const runs = [
    { ...matched, id: 'a', delivery: 'delivered' as const },
    { ...matched, id: 'b', phase: 'no_valid_candidate', metrics: {} },
    { ...matched, id: 'c', phase: 'aborted', workflow: 'bug-triage', metadata: {}, metrics: {} },
    { ...matched, id: 'd', phase: 'verified', metadata: {}, metrics: {} },
    { ...matched, id: 'z', missingState: true },
  ];
  const result = query(runs, view);
  expect(result.summary).toMatchObject({ runs: 4, ungrouped: 2, tasks: 1, delivered: 2 });
  expect(result.rows[0]).toMatchObject({ group: ['library', 0], variant: 'beta', point: 5 });
  expect(result.rows[1]?.values).toEqual({
    outcome: 'failed',
    'metrics.slow.path': null,
    'usage.rounds': 2,
  });
  expect(result.rows[2]?.values.outcome).toBe('failed');
  expect(query(runs, { ...view, filters: { 'metadata.job.id': 0 } }, 1, 1).rows).toEqual([
    result.rows[1],
  ]);
  expect(group(runs[0]!, ['metadata.job.id'])).toEqual([0]);
  expect(field(runs[0]!, 'metadata.toString')).toBeNull();
});

it('accepts only declarative paths, numeric chart fields, scalar filters and bounded columns', () => {
  for (const invalid of [
    { columns: ['logs.secret'] },
    { columns: ['metadata.x', 'metadata.x'] },
    { sort: { field: 'outcome', direction: 'ascending' } },
    { filters: { title: { evaluate: 'test' } } },
    { chart: { type: 'bar', metric: 'metadata.test' } },
    { version: 'future' },
    { script: 'code' },
  ]) {
    expect(() => readView({ ...view, ...invalid })).toThrow();
  }
});

it('uses only an explicit original baseline when configured and keeps metrics from the delivered candidate together', () => {
  const run = {
    id: 'abc',
    title: 'bytecode',
    workflow: 'compiler-opt' as const,
    phase: 'verified' as const,
    delivery: 'delivered' as const,
    labels: { instructions: { label: '指令数', baseline: 'start', unit: '条' } },
    objective: { metric: 'instructions', direction: 'minimize' as const },
    score: 3,
    metrics: { start: 9, instructions: 3 },
    history: {
      events: [{ stage: 'evaluate' as const, score: 7, round: 1, result: 'passed' as const }],
      partial: false,
    },
  };
  expect(description(run)).toContain('66.67%');
  expect(description({ ...run, metrics: { instructions: 3 } })).toContain('缺少');
});

it('groups and pages 10000 completed observations without changing the source rows', () => {
  const runs: Facts[] = Array.from({ length: 10000 }, (_, index) => ({
    ...matched,
    delivery: 'delivered',
    id: String(index),
    metadata: {
      domain: 'test',
      job: { id: index % 1000 },
      revision: String(index % 2),
    },
  }));
  const report = query(runs, view, 9900, 100);
  expect(report.summary).toMatchObject({
    runs: 10000,
    tasks: 1000,
    ungrouped: 0,
    delivered: 10000,
  });
  expect(report.rows).toHaveLength(100);
  expect(runs[0]?.id).toBe('0');
});

it('highlights the best comparable delivery from a whole task before sorting and paging', () => {
  const compact = readView({
    ...view,
    bestPerTask: true,
    sort: { field: 'score', direction: 'asc' },
  });
  const measured = (id: string, task: number, score: number): Facts => ({
    id,
    ...matched,
    score,
    comparisonGroup: 'same',
    delivery: 'delivered',
    objective: { metric: 'score', direction: 'maximize' },
    metadata: { domain: 'library', job: { id: task } },
  });
  const runs = [
    measured('a', 1, 1),
    measured('b', 2, 0),
    measured('c', 1, 10),
    measured('d', 2, 3),
    { ...measured('e', 2, 3), registered: 'later' },
  ];
  const report = query(runs, compact, 0, 1);
  expect(report.summary).toMatchObject({ runs: 5, visible: 2, delivered: 5, deliveredTasks: 2 });
  expect(report.rows).toMatchObject([{ id: 'd', best: { count: 3, ties: 2 } }]);
  expect(query(runs, compact, 1, 1).rows).toMatchObject([{ id: 'c', best: { count: 2, ties: 1 } }]);
  const expanded = query(runs, compact, 0, 10, new Set(['d']));
  expect(expanded.rows.map(row => row.id)).toEqual(['d', 'b', 'e', 'c']);
  expect(expanded.summary.visible).toBe(4);
  expect(query(runs, compact, 1, 1, new Set(['d'])).rows).toMatchObject([{ id: 'b', bestId: 'd' }]);
  expect(report.rows[0]).not.toHaveProperty('bestId');
  expect(query(runs, view).rows).toHaveLength(5);
  expect(query(runs, { ...compact, sort: { field: 'score', direction: 'desc' } }).rows[1]?.id).toBe(
    'd',
  );
});

it('never hides an intervention, missing identity, failed evaluation or different starting point', () => {
  const compact = readView({ ...view, bestPerTask: true });
  const run: Facts = {
    ...matched,
    id: 'a',
    delivery: 'delivered',
    score: 4,
    comparisonGroup: 'same',
    objective: { metric: 'cost', direction: 'minimize' },
  };
  const cases: Facts[] = [
    run,
    { ...run, id: 'b', score: 0 },
    { ...run, id: 'c', comparisonGroup: 'new' },
    { ...run, id: 'd', delivery: 'failed' },
    { ...run, id: 'e', reproducible: false },
    { ...run, id: 'f', phase: 'waiting_approval', delivery: 'running' },
    { ...run, id: 'g', metadata: {} },
    { ...run, id: 'h', metadata: {} },
    { ...run, id: 'i', objective: { metric: 'cost', direction: 'maximize' } },
    { ...matched, id: 'j', phase: 'verified' },
  ];
  const result = query(cases, compact);
  expect(result.rows.map(row => row.id)).toEqual(['b', 'c', 'd', 'e', 'f', 'i', 'j', 'g', 'h']);
  expect(result.summary).toMatchObject({
    attention: 1,
    tasks: 1,
    deliveredTasks: 1,
    visible: 9,
    ungrouped: 2,
  });
  expect(result.rows[0]?.best).toEqual({ count: 2, ties: 1 });
  expect(() => readView({ ...compact, groupBy: [] })).toThrow();
  expect(() => readView({ ...compact, bestPerTask: 'all' })).toThrow();
});
