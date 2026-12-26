import type { TrendGroup, TrendMetric, TrendPoint } from '../../analysis/trend.js';
import { bindPoint, tickIndexes, tickLabels } from './chart.js';
import { el, svg } from './elements.js';
import { metricValue, readingOf } from './measurements.js';

export type Stage = TrendPoint['stage'];
export type Column = { stage: Stage; points: (TrendPoint | undefined)[] };

export function stageName(stage: Stage, prefix: string) {
  if (stage === 'baseline') return '基线';
  if (stage === 'verify') return '独立复测';
  return prefix ? `${prefix}${stage}` : `第 ${stage} 轮`;
}

function description(point: TrendPoint | undefined, metric: TrendMetric, total?: number) {
  if (!point) return '该轮未运行';
  const value = readingOf(point, metric);
  const measured = value == null ? '无有效读数' : metricValue(metric, value, total);
  return [measured, point.selected && value !== undefined && '选中', point.note]
    .filter(Boolean)
    .join(' · ');
}

/** Align by generation number. Verification has its own column even when the
 * two searches ended at different iterations. No carry-forward or interpolation. */
export function alignTrend(groups: TrendGroup[]): Column[] {
  const lookups = groups.map(group => new Map(group.points.map(point => [point.stage, point])));
  const stages = new Set(lookups.flatMap(lookup => [...lookup.keys()]));
  const order = (stage: Stage) =>
    stage === 'baseline' ? -Infinity : stage === 'verify' ? Infinity : stage;
  return [...stages]
    .sort((left, right) => order(left) - order(right))
    .map(stage => ({ stage, points: lookups.map(lookup => lookup.get(stage)) }));
}

// Keep ordinary axes readable without expanding a near-tie into a zero-based scale.
// Use the exact endpoints when rounding might overflow or erase a difference.
function numericTicks(minimum: number, maximum: number) {
  if (minimum === maximum) return [minimum];
  const raw = (maximum - minimum) / 4;
  const unit = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 3, 5, 10].map(value => value * unit).find(value => value >= raw);
  if (!step || !Number.isFinite(step)) return [minimum, maximum];
  const first = Math.floor(minimum / step);
  const last = Math.ceil(maximum / step);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last - first > 6)
    return [minimum, maximum];
  const ticks = Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(15)),
  );
  if (
    !ticks.every(Number.isFinite) ||
    ticks[0]! > minimum ||
    ticks.at(-1)! < maximum ||
    new Set(ticks).size !== ticks.length
  )
    return [minimum, maximum];
  return ticks;
}

function countTicks(total: number) {
  const intervals = [4, 5, 3].find(count => total % count === 0);
  if (!intervals) return tickIndexes(total + 1);
  return Array.from({ length: intervals + 1 }, (_, index) => (index * total) / intervals);
}

export function trendScale(values: number[], format?: TrendMetric['format'], total?: number) {
  if (!values.length) return { ticks: [], labels: [], y: (_value: number) => 99 };
  const ticks =
    format === 'count' && total && values.every(value => value >= 0 && value <= total)
      ? countTicks(total)
      : numericTicks(Math.min(...values), Math.max(...values));
  const minimum = ticks[0]!;
  const maximum = ticks.at(-1)!;
  // Normalize signed objectives before subtracting to avoid +/-MAX_VALUE overflow.
  const factor = Math.max(Math.abs(minimum), Math.abs(maximum)) || 1;
  const low = minimum / factor;
  const span = maximum / factor - low;
  const y = (value: number) => (span === 0 ? 99 : 171 - ((value / factor - low) / span) * 145);
  const labels = tickLabels(format === 'percent' ? ticks.map(value => value * 100) : ticks);
  const suffix = format === 'speedup' ? '×' : format === 'percent' ? '%' : '';
  return { y, ticks, labels: labels.map(label => label + suffix) };
}

function label(x: string | number, y: number, text: string, css: string) {
  const node = svg('text', { x, y, class: css });
  node.textContent = text;
  return node;
}

function mark(x: string, y: number, point: TrendPoint, missing: boolean) {
  const spot = svg('svg', { x, y, width: 1, height: 1, overflow: 'visible' });
  if (missing) {
    spot.append(svg('path', { d: 'M-4 -4 L4 4 M-4 4 L4 -4', class: 'wf-missing' }));
  } else if (point.stage === 'verify') {
    spot.append(svg('path', { d: 'M0 -7 L7 0 0 7 -7 0 Z', class: 'wf-verification' }));
  } else {
    if (point.selected) spot.append(svg('circle', { r: 8, class: 'wf-chosen' }));
    spot.append(svg('circle', { r: 4, class: 'wf-observation' }));
  }
  return spot;
}

function plotArea(columns: Column[], metric: TrendMetric, target: number | null, total?: number) {
  const values = columns.flatMap(column =>
    column.points.flatMap(point => readingOf(point, metric) ?? []),
  );
  const { y, ticks, labels } = trendScale(
    values.length && target !== null ? [...values, target] : values,
    metric.format,
    total,
  );
  const graph = svg('svg', {
    width: '100%',
    height: 235,
    role: 'group',
    class: 'wf-plot',
    'aria-label': `各轮${metric.label}，方向键切换轮次`,
  });
  const spacing = 100 / Math.max(1, columns.length - 1);
  const x = (index: number) => `${columns.length === 1 ? 50 : spacing * index}%`;
  for (const [index, tick] of ticks.entries()) {
    graph.append(
      svg('line', { x1: 0, x2: '100%', y1: y(tick), y2: y(tick), class: 'wf-guide' }),
      label(-12, y(tick) + 4, labels[index]!, 'wf-tick'),
    );
  }
  if (target !== null && values.length) {
    graph.append(
      svg('line', { x1: 0, x2: '100%', y1: y(target), y2: y(target), class: 'wf-threshold' }),
    );
  }
  if (columns.length > 1 && columns.at(-1)?.stage === 'verify') {
    graph.append(
      svg('line', {
        x1: `${100 - spacing / 2}%`,
        x2: `${100 - spacing / 2}%`,
        y1: 9,
        y2: 221,
        class: 'wf-divider',
      }),
    );
  }
  const selected = svg('line', { y1: 12, y2: 198, class: 'wf-cursor' });
  graph.append(selected);
  return { graph, x, y, spacing, selected };
}

function drawSeries(
  { graph, x, y }: PlotArea,
  columns: Column[],
  metric: TrendMetric,
  series: number,
) {
  const path = svg('g', { class: `wf-series wf-series-${series}` });
  const marks: SVGSVGElement[] = [];
  for (const [index, column] of columns.entries()) {
    const point = column.points[series];
    if (!point) continue;
    const value = readingOf(point, metric);
    const last = columns[index - 1]?.points[series];
    const prior = readingOf(last, metric);
    const previous = last?.stage === 'baseline' ? 0 : last?.stage;
    if (
      value != null &&
      prior != null &&
      typeof previous === 'number' &&
      point.stage === previous + 1
    ) {
      path.append(svg('line', { x1: x(index - 1), y1: y(prior), x2: x(index), y2: y(value) }));
    }
    const height = value == null ? 192 : y(value);
    marks.push(mark(x(index), height, point, value == null));
  }
  path.append(...marks);
  graph.append(path);
}

// Hide direct labels only when they would cover another reading. The ring,
// accessible point summary and round picker remain available at every size.
function watchLabels(graph: SVGSVGElement, labels: SVGTextElement[]) {
  new ResizeObserver(() => {
    const frame = graph.getBoundingClientRect();
    if (!frame.width) return;
    const occupied = [
      ...graph.querySelectorAll('.wf-observation,.wf-missing,.wf-verification,.wf-chosen'),
    ].map(node => node.getBoundingClientRect());
    for (const caption of labels) {
      const box = caption.getBoundingClientRect();
      const visible =
        box.left >= frame.left - 1 &&
        box.right <= frame.right + 1 &&
        !occupied.some(
          other =>
            other.right + 3 > box.left &&
            other.left - 3 < box.right &&
            other.bottom + 2 > box.top &&
            other.top - 2 < box.bottom,
        );
      caption.style.visibility = visible ? 'visible' : 'hidden';
      if (visible) occupied.push(box);
    }
  }).observe(graph);
}

interface PlotSettings {
  metric: TrendMetric;
  prefix: string;
  target: number | null;
  initial: Stage;
  names: string[];
  total: number | undefined;
}

type PlotArea = ReturnType<typeof plotArea>;

function selectedLabels(
  { graph, x, y }: PlotArea,
  columns: Column[],
  { metric, prefix, total }: PlotSettings,
) {
  // Direct labels belong to the measured points. Keep the legend descriptive.
  const labels: SVGTextElement[] = [];
  for (const [index, column] of columns.entries()) {
    for (const [series, point] of column.points.entries()) {
      const value = readingOf(point, metric);
      if (!point?.selected || value == null) continue;
      const before = readingOf(columns[index - 1]?.points[series], metric);
      const after = readingOf(columns[index + 1]?.points[series], metric);
      const valley =
        before != null && after != null && y(value) - Math.max(y(before), y(after)) > 12;
      const caption = label(
        x(index),
        y(value) + (valley ? 26 : -15),
        `${stageName(column.stage, prefix)} · ${metricValue(metric, value, total)}`,
        `wf-pin-label wf-series-${series}`,
      );
      caption.setAttribute(
        'text-anchor',
        index < columns.length / 3
          ? 'start'
          : index > ((columns.length - 1) * 2) / 3
            ? 'end'
            : 'middle',
      );
      caption.setAttribute('aria-hidden', 'true');
      graph.append(caption);
      labels.push(caption);
    }
  }
  if (labels.length) watchLabels(graph, labels);
}

function columnControls(
  { x, spacing }: PlotArea,
  columns: Column[],
  { metric, names, total, prefix }: PlotSettings,
  choose: (index: number, preview?: boolean) => void,
  activate?: (point: TrendPoint) => void,
) {
  const controls: SVGGElement[] = [];
  const ticksToKeep = tickIndexes(columns.length);
  for (const [index, column] of columns.entries()) {
    const text = column.points.map(
      (point, series) =>
        (names.length > 1 ? `${names[series]} ` : '') + description(point, metric, total),
    );
    const control = svg('g', {
      role: 'button',
      class: 'wf-column',
      'aria-label': [stageName(column.stage, prefix), ...text].join('，'),
      'data-stage': column.stage,
    });
    const center = columns.length === 1 ? 50 : spacing * index;
    const left = index === 0 ? 0 : center - spacing / 2;
    const right = index === columns.length - 1 ? 100 : center + spacing / 2;
    const caption =
      typeof column.stage === 'number'
        ? `${prefix}${column.stage}`
        : column.stage === 'verify'
          ? '复测'
          : '基线';
    const sparse = ticksToKeep.includes(index);
    if (sparse || columns.length <= 20) {
      control.append(label(x(index), 218, caption, sparse ? 'wf-step' : 'wf-step wf-minor'));
    }
    control.append(
      svg('rect', {
        x: `${left}%`,
        width: `${right - left}%`,
        y: 4,
        height: 225,
        fill: 'transparent',
      }),
    );
    control.onpointermove = event => {
      if (event.pointerType !== 'touch') choose(index, true);
    };
    control.onfocus = () => choose(index);
    bindPoint(control, controls, index, () => {
      choose(index);
      if (column.points[0]) activate?.(column.points[0]);
    });
    controls.push(control);
  }

  return controls;
}

export function plot(
  columns: Column[],
  settings: PlotSettings,
  show: (column: Column, preview: boolean) => void,
  activate?: (point: TrendPoint) => void,
) {
  const { metric, target, initial, total, names } = settings;
  const area = plotArea(columns, metric, target, total);
  const { graph, x, selected } = area;
  for (const series of names.keys()) drawSeries(area, columns, metric, series);
  selectedLabels(area, columns, settings);
  const controls = columnControls(area, columns, settings, choose, activate);
  let pinned = -1;
  let shown = -1;
  function choose(index: number, preview = false) {
    if (!preview) pinned = index;
    if (preview && index === shown) return;
    shown = index;
    for (const [position, control] of controls.entries()) {
      control.setAttribute('tabindex', position === pinned ? '0' : '-1');
      control.setAttribute('aria-pressed', String(position === pinned));
      control.classList.toggle('wf-shown', position === index);
    }
    selected.setAttribute('x1', x(index));
    selected.setAttribute('x2', x(index));
    show(columns[index]!, preview);
  }
  graph.append(...controls);
  graph.onpointerleave = () => choose(pinned, true);
  const position = columns.findIndex(column => column.stage === initial);
  choose(position < 0 ? columns.length - 1 : position);
  return {
    canvas: el('div', 'wf-canvas', graph),
    select(stage: Stage) {
      const index = columns.findIndex(column => column.stage === stage);
      if (index >= 0) choose(index);
    },
  };
}
