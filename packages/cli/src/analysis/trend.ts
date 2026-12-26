import { inheritedWinner, metricUnit, selectedRound } from './model.js';
import type { History, RunSummary, StepEvidence } from './run.js';

/** A workflow declares what a measurement means. Only public, finite values
 * belong here. Missing readings occupy a column without a connecting line. */
export interface TrendMetric {
  key: string;
  label: string;
  unit?: string;
  node?: string;
  format?: 'speedup' | 'percent' | 'count' | 'decimal';
  direction?: 'minimize' | 'maximize';
  reference?: string;
  target?: number;
  groupTarget?: boolean;
}

export interface TrendPoint {
  stage: 'baseline' | number | 'verify';
  metrics: Record<string, number | null> | null;
  selected?: boolean;
  note?: string;
}

export interface TrendGroup {
  scene: string | null;
  total?: number;
  threshold?: number | null;
  points: TrendPoint[];
}

export interface TrendSeries {
  metrics: TrendMetric[];
  groups: TrendGroup[];
  prefix?: string;
  node?: string;
  note?: string;
}

export function rounds(events: StepEvidence[]) {
  return events.flatMap((item, index) =>
    item.stage === 'evaluate' && item.round
      ? [
          {
            index,
            round: item.round,
            value: item.result === 'passed' && Number.isFinite(item.score) ? item.score : undefined,
          },
        ]
      : [],
  );
}

function repairTrend(history: History): TrendSeries | undefined {
  type Duration = TrendPoint & { metrics: Record<string, number | null> };
  const points = new Map<number, Duration>();
  for (const event of history.events) {
    if (!event.round || (event.stage !== 'fix' && event.stage !== 'verify')) continue;
    const point: Duration = points.get(event.round) ?? { stage: event.round, metrics: {} };
    point.metrics[event.stage] = event.intervalMs ?? null;
    if (event.stage === 'verify') {
      if (event.result === 'passed') point.note = '验证通过';
      if (event.result === 'failed') point.note = '验证未通过';
      if (event.result === 'aborted') point.note = '已中止';
    }
    points.set(event.round, point);
  }
  const rows = [...points.values()];
  const metrics = [
    { key: 'fix', node: 'fix', label: '修复耗时', unit: 'ms' },
    { key: 'verify', node: 'verify', label: '验证耗时', unit: 'ms' },
  ].filter(metric => rows.some(point => point.metrics?.[metric.key] != null));
  if (!metrics.length) return;
  return {
    metrics,
    groups: [{ scene: null, points: rows }],
    note: '按相邻检查点计时，含排队或审批等待',
  };
}

export function historyTrend(
  run: RunSummary,
  history?: History,
  outputs: readonly { kind: string; digest: string }[] = [],
): TrendSeries | undefined {
  if (!history) return;
  const objective = run.objective;
  if (!objective) return run.workflow === 'bug-triage' ? repairTrend(history) : undefined;
  const { metric, direction, target } = objective;
  const label = run.labels?.[metric];
  const unit = metricUnit(run);
  const scores: TrendPoint[] = [];
  for (const { index, round, value } of rounds(history.events)) {
    scores.push({
      stage: round,
      metrics: { value: value ?? null },
      ...(history.events[index]?.result === 'failed' && { note: '验证未通过' }),
      ...(history.events[index]?.result === 'invalid' && { note: '无效成绩' }),
    });
  }
  if (!scores.length) return;
  const selected = selectedRound({ ...run, history, outputs });
  const inherited = inheritedWinner({ ...run, history });
  if (!history.partial && run.score !== undefined) {
    // Legacy runs may have only a winning score. Respect the first tie, but
    // never infer a winner for a resumed search from a parent's score.
    const scoreOnly = !history.rounds?.length && run.origin?.mode !== 'state';
    const winner = scores.find(
      point => point.metrics?.value === run.score && (scoreOnly || selected?.round === point.stage),
    );
    if (winner) winner.selected = true;
  }
  return {
    node: 'evaluate',
    metrics: [
      {
        key: 'value',
        label: label?.label ?? (metric === 'bytes' ? '文件大小' : metric),
        direction,
        ...(unit && { unit }),
        ...(target !== undefined && { target }),
      },
    ],
    groups: [{ scene: null, points: scores }],
    ...(inherited && { note: '沿用历史最佳' }),
  };
}
