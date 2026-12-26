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

function trace(spec: TrendMetric, scene: string | null = null): TrendSeries {
  return { metrics: [spec], groups: [{ scene, points: [{ stage: 1, metrics: { latency: 0 } }] }] };
}

it('rejects incompatible objectives and disjoint scenes before creating an overlay', () => {
  const left = trace(metric);
  for (const change of [
    { key: 'size' },
    { unit: 's' },
    { direction: 'maximize' },
    { format: 'percent' },
  ] as const) {
    expect(trendPanel([left, trace({ ...metric, ...change })])).toBeUndefined();
  }
  expect(trendPanel([left, trace(metric, 'different')])).toBeUndefined();
});

it('preserves zero, leaves invalid readings empty and keeps near-tie labels distinct', () => {
  const reading = (latency: number | null) => readingOf({ stage: 1, metrics: { latency } }, metric);
  expect(reading(0)).toBe(0);
  for (const missing of [null, Number.NaN, Infinity]) expect(reading(missing)).toBeUndefined();
  expect(trendScale([]).ticks).toStrictEqual([]);
  expect(metricValue(metric, 0)).toBe('0 ms');
  const ratio: TrendMetric = { key: 'ratio', label: '速比', format: 'speedup' };
  expect(metricValue(ratio, 0.9999999)).toBe('<1.000×');
  expect(metricValue(ratio, 1.0000001)).toBe('>1.000×');
});

it('draws only adjacent valid rounds and locates verification independently', () => {
  const columns = alignTrend([
    {
      scene: null,
      points: [
        { stage: 'baseline', metrics: { latency: 2 } },
        { stage: 1, metrics: { latency: 0 } },
        { stage: 2, metrics: null },
        { stage: 3, metrics: { latency: 1 } },
        { stage: 'verify', metrics: { latency: 1 } },
      ],
    },
    {
      scene: null,
      points: [
        { stage: 1, metrics: { latency: 3 } },
        { stage: 3, metrics: { latency: 2 } },
        { stage: 'verify', metrics: { latency: 2 } },
      ],
    },
  ]);
  expect(columns.map(column => column.stage)).toEqual(['baseline', 1, 2, 3, 'verify']);
  expect(columns[2]?.points).toEqual([{ stage: 2, metrics: null }, undefined]);
  const show = vi.fn();
  const drawing = plot(
    columns,
    { metric, prefix: '', initial: 1, target: 2, total: undefined, names: ['A', 'B'] },
    show,
  );
  const marks = vi.mocked(svg).mock.calls;
  const lines = marks.filter(([tag, attrs]) => tag === 'line' && !attrs.class);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.[1]).toMatchObject({ x1: '0%', x2: '25%' });
  expect(marks.filter(([, attrs]) => attrs.class === 'wf-missing')).toHaveLength(1);
  expect(marks.filter(([, attrs]) => attrs.class === 'wf-threshold')).toHaveLength(1);
  expect(marks.filter(([, attrs]) => attrs.class === 'wf-verification')).toHaveLength(2);
  expect(show).toHaveBeenLastCalledWith(columns[1], false);
  drawing.select('verify');
  expect(show).toHaveBeenLastCalledWith(columns[4], false);
});
