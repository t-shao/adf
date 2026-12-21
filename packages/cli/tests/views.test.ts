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
  phase: 'budget_exhausted',
  iteration: 2,
  metadata: { domain: 'library', job: { id: 0 }, revision: 'beta' },
  metrics: { 'slow.path': 5 },
};

it('preserves missing, zero and nonnumeric results, without treating absent task IDs as a group', () => {
  const runs = [
    { ...matched, id: 'a', delivery: 'delivered' as const },
    { ...matched, id: 'b', phase: 'no_valid_candidate', metrics: {} },
    { ...matched, id: 'c', workflow: 'bug-triage', metadata: {}, metrics: {} },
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
    phase: 'budget_exhausted' as const,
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
