import { pairedReadings, ratioMetric } from '../analysis/paired.js';

export interface Reading {
  readonly status: 'measured' | 'missing' | 'timeout' | 'skipped';
  readonly passed?: boolean;
  readonly critical?: boolean;
  readonly ms?: number;
  readonly outputDigest?: string;
}

export interface ReplayRow {
  readonly taskDigest: string;
  readonly family: string;
  readonly first: 'baseline' | 'proposed';
  readonly soloMs: number;
  baseline: Reading;
  mirror: Reading;
  proposed: Reading;
  snapshots?: { baseline: string; proposed: string };
}

// Offline triage only. No verdict here authorizes release or replaces the final gate.
export const limits = Object.freeze({ minGain: 0.05, maxSlowdown: 1.1, maxControlDrift: 1.05 });
export function disturbed({ soloMs, baseline, mirror }: ReplayRow) {
  if (baseline.status !== 'measured' || mirror.status !== 'measured') return false;
  const times = [soloMs, baseline.ms!, mirror.ms!];
  return (
    baseline.outputDigest !== mirror.outputDigest ||
    baseline.passed !== mirror.passed ||
    baseline.critical !== mirror.critical ||
    Math.max(...times) > limits.maxControlDrift * Math.min(...times)
  );
}

function familyEffect(family: string, rows: ReplayRow[]) {
  const complete = rows.filter(row =>
    [row.baseline, row.mirror, row.proposed].every(reading => reading.status === 'measured'),
  );
  const wins = complete.filter(
    ({ baseline, proposed }) => !baseline.passed && proposed.passed,
  ).length;
  const losses = complete.filter(
    ({ baseline, proposed }) => baseline.passed && !proposed.passed,
  ).length;
  const missing = rows.length - complete.length;
  function latency(side: 'baseline' | 'proposed') {
    return ratioMetric({
      key: 'time',
      label: 'latency',
      unit: 'ms',
      direction: 'minimize',
      samples: Object.fromEntries(rows.map(row => [row.taskDigest, row[side].ms!])),
    });
  }
  const timing = missing ? undefined : pairedReadings(latency('proposed'), latency('baseline'));
  return {
    family,
    count: rows.length,
    wins,
    losses,
    missing,
    gain: missing ? null : (wins - losses) / rows.length,
    slowdown: timing?.ratio ?? null,
  };
}

export function summarizeReplay(rows: ReplayRow[]) {
  const groups = new Map<string, ReplayRow[]>();
  for (const row of rows) {
    const group = groups.get(row.family) ?? [];
    group.push(row);
    groups.set(row.family, group);
  }
  const families = [...groups].map(([family, items]) => familyEffect(family, items));
  const missing = families.reduce((count, item) => count + item.missing, 0);
  const timeouts = rows.filter(row =>
    [row.baseline, row.mirror, row.proposed].some(arm => arm.status === 'timeout'),
  ).length;
  const interference = rows.some(disturbed);
  const gain =
    missing || interference
      ? null
      : families.reduce((sum, item) => sum + item.gain!, 0) / families.length;
  const result = { count: rows.length, missing, timeouts, families, gain, rows };
  if (interference) return { ...result, status: 'interference' as const };
  if (gain === null) return { ...result, status: 'incomplete' as const };
  const regression = families.some(
    item => item.gain! < 0 || item.slowdown === null || item.slowdown > limits.maxSlowdown,
  );
  if (regression || gain < limits.minGain || rows.some(row => row.proposed.critical))
    return { ...result, status: 'reject' as const };
  return { ...result, status: 'inspect' as const };
}
