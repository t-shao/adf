import type { TrendMetric, TrendPoint, TrendSeries } from '../../analysis/trend.js';
import { button, el, icon } from './elements.js';
import { metricValue, readingOf, selector } from './measurements.js';
import { alignTrend, type Column, plot, roundName } from './trend-plot.js';

export interface TrendSelection {
  metric?: string;
  round?: number;
}

interface Interactions {
  names?: string[];
  links?(point: TrendPoint, node?: string): HTMLElement;
  activate?(point: TrendPoint, node?: string): void;
}

function reference(series: TrendSeries[], metric: TrendMetric) {
  const direction =
    metric.direction === 'minimize'
      ? '越低越好'
      : metric.direction === 'maximize'
        ? '越高越好'
        : '';
  const note = series[0]?.note;
  return [direction, note && series.every(item => item.note === note) && note]
    .filter(Boolean)
    .join(' · ');
}

function legendFor(
  series: TrendSeries[],
  names: string[],
  metric: TrendMetric,
  target: number | null,
) {
  const legend = el('div', 'inline wf-legend');
  legend.setAttribute('role', 'group');
  legend.setAttribute('aria-label', '图例');
  if (series.length > 1) {
    for (const [index, label] of names.entries())
      legend.append(el('span', `wf-line-key wf-series-${index}`, label));
  }
  const points = series.flatMap(item => item.points);
  if (points.some(point => point.selected && readingOf(point, metric) !== undefined))
    legend.append(el('span', 'wf-ring-key', '选中候选'));
  if (target !== null) legend.append(el('span', 'wf-goal', `目标 ${metricValue(metric, target)}`));
  if (points.some(point => readingOf(point, metric) === undefined))
    legend.append(el('span', 'wf-missing-key', icon('close', 13), '无有效读数'));
  return legend;
}

function reading(point: TrendPoint | undefined, metric: TrendMetric, index: number, name?: string) {
  const value = readingOf(point, metric);
  const note = [point?.selected && value !== undefined && '选中', point?.note]
    .filter(Boolean)
    .join(' · ');
  const display = value != null ? metricValue(metric, value) : point ? '无有效读数' : '该轮未运行';
  return el(
    'div',
    'wf-value',
    name && el('span', `wf-key wf-series-${index}`, name),
    el('strong', value == null ? 'muted' : '', display),
    note && el('span', 'muted wf-decision', note),
  );
}

function sharedTarget(series: TrendSeries[], metric: TrendMetric) {
  const target = metric.target;
  if (target === undefined || !Number.isFinite(target)) return null;
  if (!series.every(item => item.metrics.find(spec => spec.key === metric.key)?.target === target))
    return null;
  return series.some(item => item.points.some(point => readingOf(point, metric) !== undefined))
    ? target
    : null;
}

function selectedRounds(series: TrendSeries[], metric: TrendMetric) {
  return new Set(
    series.flatMap(item =>
      item.points
        .filter(point => point.selected && readingOf(point, metric) !== undefined)
        .map(point => point.round),
    ),
  );
}

function roundLinks(rounds: Set<number>, choose: (round: number) => void) {
  const links = el('div', 'inline wf-picks');
  for (const round of rounds)
    links.append(button(`选中 ${roundName(round)}`, () => choose(round), 'text-link wf-winner'));
  return links;
}

function commonMetrics(series: TrendSeries[]) {
  return series[0]?.metrics.filter(metric =>
    series.every(item =>
      item.metrics.some(
        other =>
          metric.key === other.key &&
          metric.unit === other.unit &&
          metric.direction === other.direction,
      ),
    ),
  );
}

export function trendPanel(
  series: TrendSeries[],
  actions: Interactions = {},
  selection: TrendSelection = {},
) {
  const metrics = commonMetrics(series);
  if (!metrics?.length || series.length > 2 || series.some(item => !item.points.length)) return;
  const names = series.map(
    (_, index) => actions.names?.[index] ?? (index === 0 ? '基准运行' : '对照运行'),
  );
  const columns = alignTrend(series);
  const last = columns.at(-1)!.round;
  const options: [string, string][] = metrics.map(metric => [
    metric.key,
    [metric.label, metric.unit].filter(Boolean).join(' · '),
  ]);
  const choice = selector('趋势指标', options);
  if (selection.metric && metrics.some(metric => metric.key === selection.metric))
    choice.value = selection.metric;
  const meta = el('span', 'wf-reference muted');
  const filters = el(
    'div',
    'inline wf-controls',
    meta,
    metrics.length > 1 ? choice : el('strong', 'wf-metric', options[0]![1]),
  );
  const panel = el('div', 'wf-trend');
  const values = el('div', 'wf-values');
  values.setAttribute('aria-live', 'polite');
  values.setAttribute('aria-atomic', 'true');
  const links = el('div', 'inline wf-trend-actions');
  const picker = selector(
    '定位轮次',
    columns.map(column => [String(column.round), roundName(column.round)]),
  );
  let selectRound: (round: number) => void;
  picker.onchange = () => selectRound(Number(picker.value));
  function render() {
    const metric = metrics![choice.selectedIndex]!;
    const winners = selectedRounds(series, metric);
    const initial =
      selection.round ?? (series.length === 1 ? winners.values().next().value : undefined) ?? last;
    const target = sharedTarget(series, metric);
    meta.textContent = reference(series, metric);
    selection.metric = metric.key;
    const jumps = roundLinks(winners, round => selectRound(round));
    const readout = el('div', 'wf-readout', picker, values, jumps, links);
    let initialRead = true;
    function read(column: Column, preview: boolean) {
      if (!preview && !initialRead) {
        if (column.round === last) delete selection.round;
        else selection.round = column.round;
      }
      picker.value = String(column.round);
      values.replaceChildren(
        ...column.points.map((point, index) =>
          reading(point, metric, index, series.length > 1 ? names[index] : undefined),
        ),
      );
      links.replaceChildren();
      if (actions.links && column.points[0])
        links.append(actions.links(column.points[0], metric.node));
    }
    const drawing = plot(columns, { metric, target, initial, names }, read, point =>
      actions.activate?.(point, metric.node),
    );
    initialRead = false;
    selectRound = drawing.select;
    panel.replaceChildren(legendFor(series, names, metric, target), drawing.canvas, readout);
  }
  choice.onchange = render;
  render();
  return { panel, filters, selectRound: (round: number) => selectRound(round) };
}
