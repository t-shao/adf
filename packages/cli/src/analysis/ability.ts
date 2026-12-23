import { RpcFault } from '@adf/protocol';
import { type Facts, field, group, outcome, type Scalar, type View } from './model.js';

export interface Observation {
  run: Facts;
  conditions?: string;
  factors?: {
    input: string;
    setup: string;
    policy: string;
    runners: string;
    memory: string | null;
  };
  objective?: { metric: string; direction: 'maximize' | 'minimize' };
  launches?: { processes: number; agents: number };
  advice?: { state: string; call?: number }[];
}
type Variant = Scalar | null;
type Earlier = { qualified: boolean; score?: number | undefined };
type Before = (id: string, call: number) => Promise<Earlier | undefined>;

function identityField(key: string) {
  return key.startsWith('metadata.') || ['workflow', 'profile', 'revision'].includes(key);
}

function usage() {
  return { runs: 0, rounds: 0, processes: 0, agents: 0, unknown: 0 };
}

function add(cost: ReturnType<typeof usage>, { run, launches }: Observation) {
  cost.runs++;
  if (!launches || run.iteration === undefined) {
    cost.unknown++;
    return;
  }
  cost.rounds += run.iteration;
  cost.processes += launches.processes;
  cost.agents += launches.agents;
}

function totals(variant: Variant) {
  return {
    variant,
    completed: 0,
    unfinished: 0,
    unverified: 0,
    autonomous: 0,
    delivered: 0,
    guided: 0,
    first: usage(),
    retries: usage(),
    branches: usage(),
  };
}

function rates(values: ReturnType<typeof totals>) {
  const ratio = (count: number) => (values.completed ? count / values.completed : null);
  return {
    ...values,
    autonomousRate: ratio(values.autonomous),
    deliveryRate: ratio(values.delivered),
    interventionRate: ratio(values.guided),
  };
}

/** Read a pre-guidance winner only for scored workflows that received guidance after the first call. */
async function assess(row: Observation, before: Before) {
  const { run, advice = [] } = row;
  if (!row.conditions || !run.reproducible || run.phase === 'unavailable') return 'unverified';
  const status = outcome(run);
  if (status === 'running' || status === 'attention' || run.phase === 'cancel_requested')
    return 'unfinished';
  if (advice.some(item => item.state === 'uncertain' || item.state === 'reserved'))
    return 'unverified';
  const entered = advice.filter(item => item.state === 'entered');
  const delivered = status === 'delivered';
  if (!entered.length)
    return {
      guided: false,
      autonomous: delivered,
      delivered,
      score: delivered ? run.score : undefined,
    };
  const call = Math.min(...entered.map(item => item.call ?? 0));
  if (call < 1) return 'unverified';
  if (row.objective && call > 1) {
    const earlier = await before(run.id, call);
    if (!earlier) return 'unverified';
    return { guided: true, autonomous: earlier.qualified, delivered, score: earlier.score };
  }
  return { guided: true, autonomous: false, delivered, score: undefined };
}
type Assessment = Awaited<ReturnType<typeof assess>>;
interface Attempt {
  row: Observation;
  assessment: Assessment;
}
function count(target: ReturnType<typeof totals>, { row, assessment }: Attempt) {
  add(target.first, row);
  if (typeof assessment === 'string') target[assessment]++;
  else {
    target.completed++;
    if (assessment.guided) target.guided++;
    if (assessment.autonomous) target.autonomous++;
    if (assessment.delivered) target.delivered++;
  }
}

function exclusion(left?: Attempt, right?: Attempt) {
  if (!left || !right) return 'missing';
  if (left.assessment === 'unverified' || right.assessment === 'unverified') return 'unverified';
  if (left.assessment === 'unfinished' || right.assessment === 'unfinished') return 'unfinished';
  if (
    left.row.conditions !== right.row.conditions ||
    left.row.objective?.metric !== right.row.objective?.metric ||
    left.row.objective?.direction !== right.row.objective?.direction
  )
    return 'different';
  return;
}

function gain(left: Attempt, right: Attempt) {
  const { objective } = left.row;
  const baseline = left.assessment;
  const proposed = right.assessment;
  if (
    !objective ||
    typeof baseline === 'string' ||
    typeof proposed === 'string' ||
    !baseline.autonomous ||
    !proposed.autonomous ||
    baseline.score === undefined ||
    baseline.score === 0 ||
    proposed.score === undefined
  )
    return;
  const delta = (proposed.score - baseline.score) / Math.abs(baseline.score);
  const value = objective.direction === 'maximize' ? delta : -delta;
  if (Number.isFinite(value)) return value;
}

function firstResult({ row, assessment }: Attempt) {
  const score = typeof assessment === 'string' ? undefined : assessment.score;
  return { id: row.run.id, ...(score !== undefined ? { score } : {}) };
}
export interface ComparisonSample {
  baseline: ReturnType<typeof firstResult>;
  proposed: ReturnType<typeof firstResult>;
  status: NonNullable<ReturnType<typeof exclusion>> | 'paired';
  differences?: (keyof NonNullable<Observation['factors']> | 'objective')[];
}

// Explain exclusions without disclosing private fingerprints or changing eligibility.
function differences(left: Observation, right: Observation) {
  const keys: NonNullable<ComparisonSample['differences']> = [];
  for (const key of ['input', 'setup', 'policy', 'runners', 'memory'] as const) {
    if (left.factors && right.factors && left.factors[key] !== right.factors[key]) keys.push(key);
  }
  if (
    left.objective?.metric !== right.objective?.metric ||
    left.objective?.direction !== right.objective?.direction
  )
    keys.push('objective');
  return keys.length ? { differences: keys } : {};
}

function compare(variants: Variant[], tasks: Map<string, Map<Variant, Attempt>>) {
  const samples: ComparisonSample[] = [];
  const baseline = totals(variants[0]!);
  const proposed = totals(variants[1]!);
  const excluded = { missing: 0, unfinished: 0, unverified: 0, different: 0 };
  let measured = 0;
  let mean = 0;
  for (const attempts of tasks.values()) {
    const left = attempts.get(baseline.variant);
    const right = attempts.get(proposed.variant);
    if (!left && !right) continue;
    const issue = exclusion(left, right);
    if (left && right && samples.length < 40) {
      samples.push({
        baseline: firstResult(left),
        proposed: firstResult(right),
        status: issue ?? 'paired',
        ...(issue === 'different' ? differences(left.row, right.row) : {}),
      });
    }
    if (issue) {
      excluded[issue]++;
      continue;
    }
    if (!left || !right) continue;
    count(baseline, left);
    count(proposed, right);
    const improvement = gain(left, right);
    if (improvement !== undefined) {
      measured++;
      mean = mean * ((measured - 1) / measured) + improvement / measured;
    }
  }
  return {
    baseline: rates(baseline),
    proposed: rates(proposed),
    excluded,
    samples,
    paired: baseline.completed,
    measured,
    meanGain: measured ? mean : null,
  };
}

/** Input order is the durable submission order, before sorting, outcome filters or pagination. */
export async function analyze(rows: Observation[], view: View, before: Before, pair?: unknown) {
  if (
    !view.groupBy.length ||
    !view.groupBy.every(identityField) ||
    (view.compareBy && (!identityField(view.compareBy) || view.groupBy.includes(view.compareBy)))
  )
    throw new RpcFault(
      'invalid_params',
      'Choose stable identity fields and a separate comparison field',
    );
  const filters = Object.entries(view.filters ?? {});
  const scope = filters.filter(([key]) => identityField(key));
  const ignoredFilters = filters.map(([key]) => key).filter(key => !identityField(key));
  const tasks = new Map<string, Map<Variant, Attempt>>();
  const variants = new Map<Variant, ReturnType<typeof totals>>();
  let unidentified = 0;
  for (const row of rows) {
    const { run } = row;
    if (
      run.missingState ||
      run.phase === 'starting' ||
      !scope.every(([key, value]) => field(run, key) === value)
    )
      continue;
    const key = group(run, view.groupBy);
    const variant = view.compareBy ? field(run, view.compareBy) : null;
    if (!key || (view.compareBy && (variant === null || !String(variant).trim()))) {
      unidentified++;
      continue;
    }
    const stats = variants.get(variant) ?? totals(variant);
    variants.set(variant, stats);
    if (run.origin) {
      add(stats.branches, row);
      continue;
    }
    const identity = JSON.stringify(key);
    const first = tasks.get(identity) ?? new Map<Variant, Attempt>();
    if (first.has(variant)) {
      add(stats.retries, row);
      continue;
    }
    const attempt: Attempt = { row, assessment: await assess(row, before) };
    first.set(variant, attempt);
    tasks.set(identity, first);
    count(stats, attempt);
  }
  const choices = [...variants.keys()].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b), 'en', { numeric: true }),
  );
  const selected = pair ?? choices.slice(0, 2);
  if (
    pair !== undefined &&
    (!Array.isArray(pair) ||
      pair.length !== 2 ||
      pair[0] === pair[1] ||
      !view.compareBy ||
      !pair.every(key => variants.has(key)))
  )
    throw new RpcFault('invalid_params', 'Unknown comparison group');
  return {
    version: 'adf.analysis/v1' as const,
    unidentified,
    ignoredFilters,
    tasks: tasks.size,
    groups: choices.map(key => rates(variants.get(key)!)),
    ...(Array.isArray(selected) && selected.length === 2
      ? { comparison: compare(selected, tasks) }
      : {}),
  };
}

export type Analysis = Awaited<ReturnType<typeof analyze>>;
