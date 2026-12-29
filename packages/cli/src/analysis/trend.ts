import { metricUnit, selectedRound } from './model.js';
import type { History, RunSummary } from './run.js';

/** A workflow declares what a measurement means. Only public, finite values
 * belong here. Missing readings occupy a column without a connecting line. */
export interface TrendMetric {
  key: string;
  label: string;
  unit?: string;
  node?: string;
  direction?: 'minimize' | 'maximize';
  target?: number;
}

export interface TrendPoint {
  round: number;
  metrics: Record<string, number | null> | null;
  selected?: boolean;
  note?: string;
}

export interface TrendSeries {
  metrics: TrendMetric[];
  points: TrendPoint[];
  note?: string;
}

export function historyTrend(
  run: RunSummary,
  history?: History,
  outputs: readonly { kind: string; digest: string }[] = [],
): TrendSeries | undefined {
  if (!history?.rounds?.length || !run.objective) return;
  const { metric, direction, target } = run.objective;
  const unit = metricUnit(run);
  const selected = selectedRound({ ...run, history, outputs });
  return {
    metrics: [
      {
        key: metric,
        label: run.labels?.[metric]?.label ?? metric,
        direction,
        ...(unit && { unit }),
        ...(target !== undefined && { target }),
      },
    ],
    points: history.rounds.map(round => ({
      round: round.round,
      metrics: { [metric]: round.verdict === 'passed' ? (round.metrics?.[metric] ?? null) : null },
      ...(selected === round && { selected: true }),
    })),
  };
}
