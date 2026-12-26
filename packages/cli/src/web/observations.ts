import { commonMetrics } from '../analysis/model.js';
import { pairedReadings, type ratioMetric } from '../analysis/paired.js';
import type { TrendSeries } from '../analysis/trend.js';
import type { Comparison } from './contracts.js';

interface Observations {
  metric: ReturnType<typeof ratioMetric> | null | undefined;
  trend: TrendSeries | undefined;
}

/** Applied only after the caller has established a common evaluation context. */
export function matchedObservations(
  left: Observations,
  right: Observations,
): Pick<Comparison, 'paired' | 'trends' | 'unmatched'> {
  const result: Pick<Comparison, 'paired' | 'trends'> = {};
  if (left.metric !== undefined || right.metric !== undefined) {
    const paired = left.metric && right.metric && pairedReadings(left.metric, right.metric);
    if (!paired) return { unmatched: true };
    result.paired = paired;
  }
  if (left.trend && right.trend) {
    const series: [TrendSeries, TrendSeries] = [left.trend, right.trend];
    if (commonMetrics(series)?.length) result.trends = series;
  }
  return result;
}
