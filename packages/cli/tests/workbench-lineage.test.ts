import { expect, it } from 'vitest';
import { baseView } from '../src/analysis/model.js';
import type { RunSummary } from '../src/web/contracts.js';
import { families, numberedRun } from '../src/web/ui/lineage.js';
import { filterRuns } from '../src/web/ui/lists.js';

const view = { ...baseView, groupBy: ['metadata.task'], compareBy: 'metadata.plan' };

function run(id: number, extra: Partial<RunSummary> = {}): RunSummary {
  return {
    id: String(id),
    title: 'same title',
    registered: new Date(id * 1000).toISOString(),
    phase: 'verified',
    metadata: { task: 0, plan: 'A' },
    comparisonGroup: 'same inputs',
    ...extra,
  };
}

const first = run(1);
const state = run(2, { origin: { parent: '1', round: 2, mode: 'artifact', offset: 0 } });
const artifact = run(3, { origin: { parent: '1', round: 1, mode: 'artifact', offset: 0 } });
const restart = run(4, { rerunOf: '2' });
const independent = run(5, { metadata: { task: 0, plan: 'B' } });
const runs = [independent, restart, artifact, state, first];

it('only draws explicit edges, keeping grouped peers independent and siblings in start order', () => {
  const groups = families(runs, view);
  expect(groups).toHaveLength(1);
  const { rows } = groups[0]!;
  expect(rows.map(row => [row.run.id, row.parent?.id, row.lanes])).toEqual([
    ['1', undefined, []],
    ['2', '1', [true]],
    ['4', '2', [true, false]],
    ['3', '1', [false]],
    ['5', undefined, []],
  ]);
  expect(rows.map(row => row.label)).toEqual([
    'A',
    '第 2 轮 · 从方案开始',
    '重跑',
    '第 1 轮 · 从方案开始',
    'B',
  ]);
  expect(families(runs, baseView)).toHaveLength(2);
  expect(
    families(
      [first, independent, run(6, { metadata: { task: '0' } }), run(7, { metadata: {} })],
      view,
    ),
  ).toHaveLength(3);
});

it('keeps only the chain above a match and never pulls a missing source into the view', () => {
  const rows = families(runs, view, [restart])[0]!.rows;
  expect(rows.map(row => [row.run.id, row.context])).toEqual([
    ['1', true],
    ['2', true],
    ['4', false],
  ]);
  const orphan = families([first, restart], view, [restart])[0]!.rows;
  expect(orphan).toHaveLength(1);
  expect(orphan[0]?.parent).toBeUndefined();
  expect(families(runs, view, [])).toEqual([]);
});

it('looks up the same displayed number across the results, filtered views and queue', () => {
  expect(numberedRun(runs, ' #4 ')).toBe(restart.id);
  expect(numberedRun(runs, '#404')).toBeNull();
  expect(numberedRun(runs, 'text')).toBeUndefined();
  expect(filterRuns(runs, { query: '#4', status: 'all' })).toEqual([restart]);
  expect(filterRuns(runs, { query: '#4', status: 'wait' })).toEqual([]);
  expect(families([state, restart], view, [restart], runs)[0]?.rows.map(row => row.number)).toEqual(
    [2, 4],
  );
});

it('breaks malformed cycles without losing a descendant or inventing a parent', () => {
  const records = [
    restart,
    run(2, { rerunOf: '1' }),
    run(1, { rerunOf: '2' }),
    run(3, { rerunOf: '3' }),
  ];
  const rows = families(records, baseView).flatMap(group => group.rows);
  expect(rows).toHaveLength(records.length);
  expect(rows.filter(row => row.parent).map(row => row.run.id)).toEqual(['4']);
});

it('bounds indentation and keeps the actual source number for long chains, including under search', () => {
  const chain = Array.from({ length: 5000 }, (_, index) =>
    run(index + 2, { rerunOf: String(index + 1) }),
  );
  const all = [first, ...chain].reverse();
  const rows = families(all, view, [chain.at(-1)!])[0]!.rows;
  expect(rows).toHaveLength(5001);
  expect(rows.at(-1)).toMatchObject({ depth: 5000, number: 5001, sourceNumber: 5000 });
  expect(rows.every(row => row.lanes.length <= 4)).toBe(true);
});
