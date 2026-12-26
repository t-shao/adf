import type { History } from './run.js';
import type { TrendSeries } from './trend.js';

/** JSON-only analysis shared by the browser and the local client. No evaluation of expressions. */
export type Scalar = number | string | boolean;
export type Values = Readonly<Record<string, unknown>>;
export interface View {
  version: 'adf.view/v1';
  title: string;
  groupBy: string[];
  compareBy?: string;
  bestPerTask?: boolean;
  columns: string[];
  filters?: Record<string, Scalar>;
  sort?: { field: string; direction: 'asc' | 'desc' };
  chart?: { metric: string; type: 'bar' | 'dot' };
}
export interface SavedView {
  id: string;
  personal: boolean;
  view: View;
}

export interface Metric {
  label: string;
  unit?: string;
  direction?: 'maximize' | 'minimize';
  baseline?: string;
}

export interface Facts {
  id: string;
  title: string;
  workflow?: string;
  profile?: string;
  phase: string;
  delivery?: 'running' | 'delivered' | 'failed';
  registered?: string;
  updated?: string;
  metadata?: Values;
  metrics?: Readonly<Record<string, number>>;
  labels?: Readonly<Record<string, Metric>>;
  iteration?: number;
  score?: number;
  objective?: { metric: string; direction: 'maximize' | 'minimize'; target?: number };
  /** Session-only equivalence class of input, evaluator and objective. */
  comparisonGroup?: string;
  reproducible?: boolean;
  targetMet?: boolean;
  revision?: string;
  strategy?: string;
  strategySource?: 'agent' | 'workflow';
  origin?: { parent: string; round: number; mode: 'state' | 'artifact'; offset: number };
  missingState?: boolean;
}

export const baseView: View = {
  version: 'adf.view/v1',
  title: '全部成果',
  groupBy: [],
  columns: ['outcome', 'score', 'usage.rounds', 'updated'],
};

export function outcome(run: Facts) {
  if (run.phase === 'recorded' || run.phase === 'completed') return run.phase;
  if (['pending', 'publishing', 'starting'].includes(run.phase)) return 'running';
  if (
    [
      'waiting_approval',
      'uncertain',
      'interrupted',
      'cancel_needs_recovery',
      'unavailable',
    ].includes(run.phase)
  )
    return 'attention';
  if (run.phase === 'cancel_requested' || run.phase === 'cancelled' || run.phase === 'rejected')
    return 'stopped';
  if (run.phase === 'no_valid_candidate' || run.phase === 'aborted') return 'failed';
  if (run.delivery) return run.delivery;
  return run.phase === 'verified' || run.phase === 'target_met' ? 'delivered' : 'failed';
}

export function metricUnit(
  run: Pick<Facts, 'labels' | 'objective'>,
  metric = run.objective?.metric,
) {
  if (metric) return run.labels?.[metric]?.unit ?? (metric === 'bytes' ? '字节' : undefined);
}

export function inProgress(run: Facts) {
  return ['waiting_approval', 'pending', 'interrupted', 'uncertain', 'publishing'].includes(
    run.phase,
  );
}

/** Only identify a winning round when the published file confirms it. */
export function selectedRound(
  run: Facts & { history?: History; outputs: readonly { kind: string; digest: string }[] },
) {
  if (run.history?.partial) return;
  const last = run.history?.rounds?.findLast(round => round.selected);
  if (last?.verdict !== 'passed') return;
  if (!run.outputs.length) return inProgress(run) ? last : undefined;
  if (outcome(run) !== 'delivered') return;
  if (run.outputs.some(output => output.kind === 'candidate' && output.digest === last.candidate))
    return last;
}

export function inheritedWinner(run: Facts & { history?: History }) {
  return (
    run.origin?.mode === 'state' &&
    !run.history?.partial &&
    run.history?.rounds?.length &&
    !run.history.rounds.some(round => round.selected) &&
    run.score !== undefined
  );
}

function scalar(value: unknown): value is Scalar {
  return (
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

export const viewFields: readonly string[] = [
  'title',
  'outcome',
  'profile',
  'workflow',
  'phase',
  'score',
  'usage.rounds',
  'targetMet',
  'registered',
  'updated',
  'revision',
  'strategy',
  'strategySource',
];

export function field(run: Facts, path: string): Scalar | null {
  if (path === 'outcome') return outcome(run);
  if (path === 'usage.rounds') return run.iteration ?? null;
  if (path.startsWith('metrics.')) {
    const metric = path.slice('metrics.'.length);
    return run.metrics && Object.hasOwn(run.metrics, metric) ? (run.metrics[metric] ?? null) : null;
  }
  if (path.startsWith('metadata.')) {
    let current: unknown = run.metadata;
    for (const part of path.slice('metadata.'.length).split('.')) {
      if (
        !current ||
        typeof current !== 'object' ||
        Array.isArray(current) ||
        !Object.hasOwn(current, part)
      )
        return null;
      current = (current as Values)[part];
    }
    return scalar(current) ? current : null;
  }
  if (!viewFields.includes(path) || !Object.hasOwn(run, path)) return null;
  const value = run[path as keyof Facts];
  return scalar(value) ? value : null;
}

export function fields(runs: readonly Facts[]) {
  // The task title is already the fixed first column in the editor.
  const names = new Set(viewFields.filter(key => key !== 'title'));
  function add(values: Values, path: string, depth: number) {
    if (depth > 6 || names.size >= 256) return;
    for (const [name, value] of Object.entries(values)) {
      const key = `${path}.${name}`;
      if (!name || name.includes('.') || key.length > 128) continue;
      if (scalar(value)) names.add(key);
      else if (value && typeof value === 'object' && !Array.isArray(value))
        add(value as Values, key, depth + 1);
      if (names.size >= 256) return;
    }
  }
  for (const run of runs) {
    if (run.metadata) add(run.metadata, 'metadata', 1);
    for (const metric of Object.keys(run.metrics ?? {}))
      if (metric.length <= 120 && names.size < 256) names.add(`metrics.${metric}`);
  }
  return [...names];
}

function order(left: Scalar | null, right: Scalar | null, direction: string) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const delta =
    typeof left === 'number' && typeof right === 'number'
      ? left - right
      : String(left).localeCompare(String(right), 'zh-CN', { numeric: true });
  return direction === 'asc' ? delta : -delta;
}

export function group(run: Facts, paths: readonly string[]) {
  const values = paths.map(path => field(run, path));
  return values.length && values.every(value => value !== null && String(value).trim().length > 0)
    ? (values as Scalar[])
    : null;
}

export function inView(run: Facts, view: View) {
  return (
    !run.missingState &&
    run.phase !== 'starting' &&
    Object.entries(view.filters ?? {}).every(([key, value]) => field(run, key) === value)
  );
}

interface Member {
  run: Facts;
  group: Scalar[] | null;
  best?: { count: number; ties: number };
  // Only the interactive expansion uses this. Its leading row can be on a previous page.
  bestId?: string;
}

/** Ranking only selects a delivered artifact to highlight. Keep different inputs,
 * unverified references and every outstanding decision visible on their own. */
function highlights(members: Member[], expanded?: ReadonlySet<string>) {
  if (members.length < 2) return members;
  const cohorts = new Map<string | Member, Member[]>();
  for (const member of members) {
    const { run } = member;
    const key =
      member.group &&
      run.comparisonGroup &&
      run.objective &&
      Number.isFinite(run.score) &&
      run.reproducible !== false &&
      outcome(run) === 'delivered'
        ? JSON.stringify([run.comparisonGroup, run.objective.metric, run.objective.direction])
        : member;
    const peers = cohorts.get(key) ?? [];
    peers.push(member);
    cohorts.set(key, peers);
  }
  return [...cohorts.values()].flatMap(peers => {
    if (peers.length === 1) return peers;
    const sign = peers[0]!.run.objective!.direction === 'minimize' ? 1 : -1;
    const first = peers.reduce((leading, candidate) => {
      const delta = sign * (candidate.run.score! - leading.run.score!);
      if (delta !== 0) return delta < 0 ? candidate : leading;
      const earlier =
        (candidate.run.registered ?? '').localeCompare(leading.run.registered ?? '') ||
        candidate.run.id.localeCompare(leading.run.id);
      return earlier < 0 ? candidate : leading;
    });
    const ties = peers.filter(member => member.run.score === first.run.score).length;
    first.best = { count: peers.length, ties };
    return expanded?.has(first.run.id)
      ? [
          first,
          ...peers
            .filter(member => member !== first)
            .map(member => ({ ...member, bestId: first.run.id })),
        ]
      : [first];
  });
}

export function query(
  runs: readonly Facts[],
  view: View,
  offset = 0,
  limit = 100,
  expanded?: ReadonlySet<string>,
) {
  const selected = runs.filter(run => inView(run, view));
  const sort = view.sort ?? { field: 'updated', direction: 'desc' };
  const compare = (left: Facts, right: Facts) =>
    order(field(left, sort.field), field(right, sort.field), sort.direction) ||
    left.id.localeCompare(right.id);
  if (limit > 0) selected.sort(compare);
  const groups = new Map<string, Member[]>();
  const deliveredTasks = new Set<string>();
  let ungrouped = 0;
  let delivered = 0;
  let attention = 0;
  let latest = '';
  for (const run of selected) {
    const identity = group(run, view.groupBy);
    if (!identity) ungrouped++;
    const state = outcome(run);
    if (state === 'delivered') delivered++;
    if (state === 'attention') attention++;
    if ((run.updated ?? '') > latest) latest = run.updated!;
    const key = identity ? JSON.stringify(identity) : run.id;
    if (identity && state === 'delivered') deliveredTasks.add(key);
    const members = groups.get(key) ?? [];
    members.push({ run, group: identity });
    groups.set(key, members);
  }
  const ordered = [...groups.values()];
  if (view.bestPerTask) {
    for (const [index, members] of ordered.entries())
      ordered[index] = highlights(members, expanded);
    if (limit > 0) ordered.sort((left, right) => compare(left[0]!.run, right[0]!.run));
  }
  const visible = ordered.flat();
  const rows = visible.slice(offset, offset + limit).map(({ run, group, best, bestId }) => ({
    id: run.id,
    group,
    ...(best ? { best } : {}),
    ...(bestId ? { bestId } : {}),
    variant: view.compareBy ? field(run, view.compareBy) : null,
    values: Object.fromEntries(view.columns.map(key => [key, field(run, key)])),
    ...(view.chart ? { point: field(run, view.chart.metric) } : {}),
  }));
  return {
    summary: {
      runs: selected.length,
      visible: visible.length,
      deliveredTasks: deliveredTasks.size,
      tasks: groups.size - ungrouped,
      ungrouped,
      delivered,
      attention,
      latest: latest || null,
    },
    offset,
    limit,
    rows,
  };
}

export function commonMetrics(series: TrendSeries[]) {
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
