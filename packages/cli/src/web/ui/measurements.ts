import type { TrendMetric, TrendPoint } from '../../analysis/trend.js';
import { el } from './elements.js';
import { number } from './language.js';

/** One missing-value rule for plotted marks, labels and keyboard readouts. */
export function readingOf(point: TrendPoint | undefined, metric: TrendMetric) {
  const value = point?.metrics?.[metric.key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatSpeedup(value: number) {
  const rounded = value.toFixed(3);
  // A case in the slowdown filter must not appear to exactly match the baseline.
  if (rounded === '1.000' && value !== 1) {
    const precise = value.toFixed(5);
    if (precise !== '1.00000') return `${precise}×`;
    return value < 1 ? '<1.000×' : '>1.000×';
  }
  return `${rounded}×`;
}

export function metricValue(metric: TrendMetric, value: number, total?: number) {
  if (metric.format === 'speedup') return formatSpeedup(value);
  if (metric.format === 'percent') return `${(value * 100).toFixed(2)}%`;
  if (metric.format === 'count' && total) return `${value} / ${total}`;
  const text = metric.format === 'decimal' ? value.toFixed(4) : number(value);
  return [text, metric.unit].filter(Boolean).join(' ');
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
