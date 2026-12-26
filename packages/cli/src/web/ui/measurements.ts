import type { TrendMetric, TrendPoint } from '../../analysis/trend.js';
import { el } from './elements.js';
import { number } from './language.js';

/** One missing-value rule for plotted marks, labels and keyboard readouts. */
export function readingOf(point: TrendPoint | undefined, metric: TrendMetric) {
  const value = point?.metrics?.[metric.key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function metricValue(metric: TrendMetric, value: number) {
  const text = number(value);
  if (!metric.unit) return text;
  return metric.unit === '%' ? `${text}%` : `${text} ${metric.unit}`;
}

export function selector(label: string, options: [string, string][]) {
  const control = el('select', 'wf-choice-input');
  control.setAttribute('aria-label', label);
  for (const [value, text] of options) {
    const option = el('option', '', text);
    option.value = value;
    control.append(option);
  }
  return control;
}

/** Includes queueing and review time. This is not a benchmark measurement. */
export function interval(ms: number) {
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60000) return `${number(ms / 1000)} 秒`;
  return `${Math.floor(ms / 60000)} 分 ${Math.floor((ms % 60000) / 1000)} 秒`;
}

export function roundName(round: number) {
  return round === 0 ? '基线' : `第 ${round} 轮`;
}
