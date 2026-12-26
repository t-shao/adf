import type { TrendGroup, TrendMetric, TrendPoint, TrendSeries } from '../../analysis/trend.js';
import { button, el, icon, svg } from './elements.js';
import { metricValue, readingOf, selector } from './measurements.js';
import { alignTrend, type Column, plot, type Stage, stageName } from './trend-plot.js';

export interface TrendInteractions {
  names?: string[];
  links?(point: TrendPoint, node?: string): HTMLElement;
  activate?(point: TrendPoint, node?: string): void;
}

function reference(series: TrendSeries[], group: TrendGroup, metric: TrendMetric) {
  const reference =
    metric.reference ??
    (metric.direction === 'minimize'
      ? '越低越好'
      : metric.direction === 'maximize'
        ? '越高越好'
        : '');
  return [
    group.total && `${group.total} 例`,
    reference,
    series.every(item => item.note === series[0]?.note) && series[0]?.note,
  ]
    .filter(Boolean)
    .join(' · ');
}

function legendFor(
  groups: TrendGroup[],
  names: string[],
  metric: TrendMetric,
  target: number | null,
) {
  const legend = el('div', 'inline wf-legend');
  legend.setAttribute('role', 'group');
  legend.setAttribute('aria-label', '图例');
  if (groups.length > 1) {
    for (const [index, label] of names.entries()) {
      legend.append(el('span', `wf-line-key wf-series-${index}`, label));
    }
  }
  if (
    groups.some(group =>
      group.points.some(point => point.selected && readingOf(point, metric) != null),
    )
  ) {
    legend.append(el('span', 'wf-ring-key', '选中候选'));
  }
  if (
    groups.some(group =>
      group.points.some(
        point => point.stage === 'verify' && readingOf(point, metric) !== undefined,
      ),
    )
  ) {
    const diamond = svg('svg', { width: 12, height: 12, 'aria-hidden': 'true' });
    diamond.append(svg('path', { d: 'M6 0L12 6 6 12 0 6Z', fill: 'currentColor' }));
    legend.append(el('span', 'wf-verify-key', diamond, '独立复测'));
  }
  if (target !== null) {
    const label = metric.groupTarget ? '逐例目标' : '目标';
    legend.append(
      el('span', 'wf-goal', `${label} ${metricValue(metric, target, groups[0]!.total)}`),
    );
  }
  if (groups.some(group => group.points.some(point => readingOf(point, metric) == null)))
    legend.append(el('span', 'wf-missing-key', icon('close', 13), '无有效读数'));
  return legend;
}

function reading(
  point: TrendPoint | undefined,
  metric: TrendMetric,
  group: TrendGroup,
  prefix: string,
  index: number,
  label?: string,
) {
  const value = readingOf(point, metric);
  const selected = group.points.find(
    item => item.selected && readingOf(item, metric) !== undefined,
  );
  const frozen =
    point?.stage === 'verify' && selected ? `来自 ${stageName(selected.stage, prefix)}` : undefined;
  const detail = [point?.selected && value !== undefined && '选中', frozen, point?.note]
    .filter(Boolean)
    .join(' · ');
  const display =
    value != null ? metricValue(metric, value, group.total) : point ? '无有效读数' : '该轮未运行';
  return el(
    'div',
    'wf-value',
    label && el('span', `wf-key wf-series-${index}`, label),
    el('strong', value == null ? 'muted' : '', display),
    detail && el('span', 'muted wf-decision', detail),
  );
}

function roundPicker(columns: Column[], prefix: string, select: (stage: Stage) => void) {
  const choice = selector(
    '定位轮次',
    columns.map(column => [String(column.stage), stageName(column.stage, prefix)]),
  );
  choice.onchange = () => select(columns[choice.selectedIndex]!.stage);
  return choice;
}

function sharedTarget(
  series: TrendSeries[],
  groups: TrendGroup[],
  metric: TrendMetric,
): number | null {
  const targets = series.map((item, index) =>
    metric.groupTarget
      ? groups[index]!.threshold
      : item.metrics.find(spec => spec.key === metric.key)?.target,
  );
  const first = targets[0];
  if (
    typeof first !== 'number' ||
    !Number.isFinite(first) ||
    targets.some(value => value !== first)
  )
    return null;
  return groups.some(group => group.points.some(point => readingOf(point, metric) !== undefined))
    ? first
    : null;
}

function sameMetric(first: TrendMetric, second: TrendMetric) {
  return (
    first.key === second.key &&
    first.unit === second.unit &&
    first.direction === second.direction &&
    first.format === second.format &&
    first.reference === second.reference &&
    Boolean(first.groupTarget) === Boolean(second.groupTarget)
  );
}

function winnerLinks(
  groups: TrendGroup[],
  metric: TrendMetric,
  prefix: string,
  select: (stage: Stage) => void,
) {
  const links = el('div', 'inline wf-picks');
  const selected = new Set(
    groups.flatMap(group =>
      group.points
        .filter(point => point.selected && readingOf(point, metric) !== undefined)
        .map(point => point.stage),
    ),
  );
  for (const stage of selected) {
    const jump = button(
      `选中 ${stageName(stage, prefix)}`,
      () => select(stage),
      'text-link wf-winner',
    );
    jump.title = '定位选中轮次';
    links.append(jump);
  }
  return links;
}

function trendControls(first: TrendSeries, series: TrendSeries[]) {
  const metrics = first.metrics.filter(metric =>
    series.every(item => item.metrics.some(spec => sameMetric(metric, spec))),
  );
  const options = first.groups.filter(group =>
    series.every(item =>
      item.groups.some(
        other =>
          other.scene === group.scene && other.total === group.total && other.points.length > 0,
      ),
    ),
  );
  if (!metrics.length || !options.length) return;
  const choice = selector(
    '趋势指标',
    metrics.map(item => [item.key, [item.label, item.unit].filter(Boolean).join(' · ')]),
  );
  const scene = selector(
    '趋势场景',
    options.map(group => [group.scene ?? '', group.scene ?? '全部场景']),
  );
  const metricName = el(
    'strong',
    'wf-metric',
    metrics[0]!.label,
    metrics[0]!.unit && ` · ${metrics[0]!.unit}`,
  );
  const filters = el(
    'div',
    'inline wf-controls',
    metrics.length > 1 ? choice : metricName,
    options.length > 1 && scene,
  );
  const meta = el('span', 'wf-reference muted');
  filters.prepend(meta);
  return { choice, scene, metrics, options, filters, meta };
}

export function trendPanel(series: TrendSeries[], interactions: TrendInteractions = {}) {
  const first = series[0];
  if (!first || series.length > 2) return;
  const prefix = first.prefix ?? '';
  const names = series.map(
    (_, index) => interactions.names?.[index] ?? (index === 0 ? '基准运行' : '对照运行'),
  );
  const controls = trendControls(first, series);
  if (!controls) return;
  const { choice, scene, metrics, options, filters, meta } = controls;
  const defaultNode = first.node;
  const panel = el('div', 'wf-trend');
  const readout = el('div', 'wf-readout');
  const values = el('div', 'wf-values');
  values.setAttribute('aria-live', 'polite');
  values.setAttribute('aria-atomic', 'true');
  const links = el('div', 'inline wf-trend-actions');
  let active: Stage | undefined;
  let selectRound: (stage: Stage) => void;
  function render() {
    const selectedGroup = options[scene.selectedIndex]!;
    const groups = series.map(
      item => item.groups.find(group => group.scene === selectedGroup.scene)!,
    );
    const columns = alignTrend(groups);
    const last = columns.at(-1)!.stage;
    const metric = metrics[choice.selectedIndex]!;
    const selected =
      series.length === 1 && last !== 'verify'
        ? selectedGroup.points.find(
            point => point.selected && readingOf(point, metric) !== undefined,
          )
        : undefined;
    const initial = active ?? selected?.stage ?? last;
    const node = metric.node ?? defaultNode;
    const target = sharedTarget(series, groups, metric);
    meta.textContent = reference(series, selectedGroup, metric);
    const picker = roundPicker(columns, prefix, stage => selectRound(stage));
    const winners = winnerLinks(groups, metric, prefix, stage => selectRound(stage));
    readout.replaceChildren(picker, values, winners, links);
    function read(column: Column, preview: boolean) {
      if (!preview) active = column.stage;
      picker.value = String(column.stage);
      const rows = column.points.map((point, index) =>
        reading(
          point,
          metric,
          groups[index]!,
          prefix,
          index,
          series.length > 1 ? names[index] : undefined,
        ),
      );
      values.replaceChildren(...rows);
      links.replaceChildren();
      if (interactions.links && column.points[0])
        links.append(interactions.links(column.points[0], node));
    }
    const drawing = plot(
      columns,
      { metric, prefix, target, initial, names, total: selectedGroup.total },
      read,
      point => interactions.activate?.(point, node),
    );
    selectRound = drawing.select;
    const legend = legendFor(groups, names, metric, target);
    panel.replaceChildren(legend, drawing.canvas, readout);
  }
  choice.onchange = scene.onchange = render;
  render();
  return {
    panel,
    filters,
    selectRound: (stage: Stage) => selectRound(stage),
  };
}
