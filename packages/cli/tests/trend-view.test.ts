import { expect, it, vi } from 'vitest';
import type { TrendMetric, TrendSeries } from '../src/analysis/trend.js';
import { svg } from '../src/web/ui/elements.js';
import { metricValue, readingOf } from '../src/web/ui/measurements.js';
import { trendPanel } from '../src/web/ui/trend.js';
import { alignTrend, plot, trendScale } from '../src/web/ui/trend-plot.js';

// Observe SVG creation without installing a DOM implementation.
vi.mock('../src/web/ui/elements.js', () => ({
  el: vi.fn(),
  svg: vi.fn(() => ({
    append: vi.fn(),
    setAttribute: vi.fn(),
    classList: { toggle: vi.fn() },
  })),
}));

const metric: TrendMetric = { key: 'latency', label: '延迟', unit: 'ms', direction: 'minimize' };

function trace(spec: TrendMetric): TrendSeries {
  return { metrics: [spec], points: [{ round: 1, metrics: { latency: 0 } }] };
}

it('rejects incompatible objectives before creating an overlay', () => {
  const left = trace(metric);
  for (const change of [{ key: 'size' }, { unit: 's' }, { direction: 'maximize' }] as const) {
    expect(trendPanel([left, trace({ ...metric, ...change })])).toBeUndefined();
  }
  expect(trendPanel([left, { ...left, points: [] }])).toBeUndefined();
});

it('preserves zero, leaves invalid readings empty and keeps near-tie labels distinct', () => {
  const reading = (latency: number | null) => readingOf({ round: 1, metrics: { latency } }, metric);
  expect(reading(0)).toBe(0);
  for (const missing of [null, Number.NaN, Infinity]) expect(reading(missing)).toBeUndefined();
  expect(trendScale([]).ticks).toStrictEqual([]);
  expect(metricValue(metric, 0)).toBe('0 ms');
  expect(metricValue({ ...metric, unit: '%' }, 0)).toBe('0%');
});

it('draws only adjacent valid rounds and preserves missing readings', () => {
  const columns = alignTrend([
    {
      points: [
        { round: 1, metrics: { latency: 0 } },
        { round: 2, metrics: null },
        { round: 3, metrics: { latency: 1 } },
      ],
    },
    {
      points: [
        { round: 1, metrics: { latency: 3 } },
        { round: 2, metrics: { latency: 2 } },
      ],
    },
  ]);
  expect(columns.map(column => column.round)).toEqual([1, 2, 3]);
  expect(columns[1]?.points).toEqual([
    { round: 2, metrics: null },
    { round: 2, metrics: { latency: 2 } },
  ]);
  const show = vi.fn();
  const drawing = plot(columns, { metric, initial: 1, target: 2, names: ['A', 'B'] }, show);
  const marks = vi.mocked(svg).mock.calls;
  const lines = marks.filter(([tag, attrs]) => tag === 'line' && !attrs.class);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.[1]).toMatchObject({ x1: '0%', x2: '50%' });
  expect(marks.filter(([, attrs]) => attrs.class === 'wf-missing')).toHaveLength(1);
  expect(marks.filter(([, attrs]) => attrs.class === 'wf-threshold')).toHaveLength(1);
  expect(show).toHaveBeenLastCalledWith(columns[0], false);
  drawing.select(3);
  expect(show).toHaveBeenLastCalledWith(columns[2], false);
});
