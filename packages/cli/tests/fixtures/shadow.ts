import { createHash } from 'node:crypto';
import { canonicalJson, computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import type { AssetChange, BlobStore, MemoryRun, ProjectRsi } from '@adf/runtime/host';
import { pairedReadings, ratioMetric } from '../../src/analysis/paired.js';
import type { ValidationPlan } from '../../src/index.js';

// Synthetic selection fixture only. Timing comes from the test, never a live runner.
type Plan = Pick<ValidationPlan, 'profile' | 'role' | 'revision' | 'split' | 'change'>;

export interface ShadowWindow {
  /** Selection inputs in their registered order. External responses are pre-decision snapshots. */
  readonly requests: readonly { input: string; external: string; soloMs: number }[];
  /** Recorded service time in a deterministic replay. No live dispatch or wall-clock timer. */
  readonly deadlineMs: number;
  readonly mode: {
    readonly kind: 'fixed';
    readonly baseline: AssetChange;
    readonly memory: readonly MemoryRun[];
  };
}

/** Trusted, synchronous owner functions on inert data. No workflow, service or effect handler. */
export interface ShadowHost {
  decide(input: {
    asset: AssetChange;
    input: string;
    external: string;
    memory: ReturnType<MemoryRun['session']>;
  }): { output: string; ms: number } | undefined;
  grade(taskDigest: string, output: string): { passed: boolean; critical?: boolean };
}

const identifier = (value: string) => /^[a-f0-9]{64}$/.test(value);
const positive = (value: number) => Number.isFinite(value) && value > 0;
const skipped: Reading = Object.freeze({ status: 'skipped' });
type Request = ShadowWindow['requests'][number];
function measure(
  host: ShadowHost,
  role: string,
  request: Request,
  task: string,
  asset: AssetChange,
  memory: MemoryRun,
  deadline: number,
): Reading {
  const missing = { status: 'missing' } as const;
  try {
    const result = host.decide({
      input: request.input,
      external: request.external,
      asset: structuredClone(asset),
      memory: memory.session(role, () => {}),
    });
    if (!result) return missing;
    const data = normalizeJsonValue(result);
    if (
      typeof data.output !== 'string' ||
      !positive(data.ms) ||
      Object.keys(data).some(key => key !== 'output' && key !== 'ms')
    )
      return missing;
    if (data.ms > deadline) return { status: 'timeout', ms: data.ms };
    const { passed, critical = false } = host.grade(task, data.output);
    if (typeof passed !== 'boolean' || typeof critical !== 'boolean') return missing;
    return {
      status: 'measured',
      ms: data.ms,
      passed,
      critical,
      outputDigest: digest(data.output),
    };
  } catch {
    // A failed request stays in the registered denominator. Never return exception text.
    return missing;
  }
}

function registerRequests(
  selection: NonNullable<Plan['split']>['selection'],
  requests: readonly Request[],
  mode: ShadowWindow['mode'],
  role: string,
) {
  // Within each family alternate A→B / B→A. Only odd families leave an extra
  // first position, so alternate that extra across odd families as well.
  const sizes = new Map<string, number>();
  for (const { family } of selection) sizes.set(family, (sizes.get(family) ?? 0) + 1);
  const counts = new Map<string, number>();
  let next = 0;
  for (const [family, count] of sizes) counts.set(family, count % 2 ? next++ : 0);
  return selection.map(({ taskDigest, family }, index) => {
    const { input, external, soloMs } = requests[index]!;
    if (
      typeof input !== 'string' ||
      typeof external !== 'string' ||
      !positive(soloMs) ||
      createHash('sha256').update(input).digest('hex') !== taskDigest
    )
      throw new Error('Selection request does not match the registered input');
    const memory = mode.memory[index];
    if (!memory?.readOnly || !memory.manifest.snapshots[role])
      throw new Error('Expected a read-only pre-decision snapshot');
    const count = counts.get(family)!;
    counts.set(family, count + 1);
    const first: ReplayRow['first'] = count % 2 ? 'proposed' : 'baseline';
    return {
      taskDigest,
      family,
      first,
      soloMs,
      externalDigest: digest(external),
      memoryDigest: memory.manifest.snapshots[role],
    };
  });
}

export async function prepareShadowReplay(
  rsi: Pick<ProjectRsi, 'registerSplit'>,
  blobs: BlobStore,
  plan: Plan,
  window: ShadowWindow,
  functions: ShadowHost,
) {
  const { decide, grade } = functions;
  const { role, profile, revision } = plan;
  const split = plan.split && normalizeJsonValue(plan.split);
  const candidate = normalizeJsonValue(plan.change);
  const requests = normalizeJsonValue(window.requests);
  const { deadlineMs } = window;
  if (
    !split?.selection.length ||
    requests.length !== split.selection.length ||
    !identifier(revision) ||
    !positive(deadlineMs)
  )
    throw new Error('Expected a frozen selection window');
  const mode = {
    kind: 'fixed' as const,
    baseline: normalizeJsonValue(window.mode.baseline),
    memory: [...window.mode.memory],
  };
  if (
    window.mode.kind !== 'fixed' ||
    mode.memory.length !== requests.length ||
    mode.baseline.kind !== candidate.kind ||
    (mode.baseline.kind === 'skill' &&
      candidate.kind === 'skill' &&
      mode.baseline.id !== candidate.id)
  )
    throw new Error('Expected one fixed asset and a snapshot for each request');
  const roster = registerRequests(split.selection, requests, mode, role);
  const cohort = rsi.registerSplit(split);
  const record = {
    version: 'adf.shadow/v1',
    profile,
    role,
    revision,
    cohort,
    candidate: digest(candidate),
    roster,
    mode: mode.kind,
    policy: digest(mode.baseline),
    deadlineMs,
    limits,
  };
  const { digest: id } = await blobs.putBytes(Buffer.from(canonicalJson(record)));
  let used = false;
  return {
    id,
    async run() {
      if (used) throw new Error('Shadow window already dispatched');
      used = true;
      const rows: ReplayRow[] = roster.map(entry => ({
        ...entry,
        baseline: skipped,
        proposed: skipped,
        mirror: skipped,
      }));
      const order = ['mirror', 'baseline', 'proposed'] as const;
      for (const [index, row] of rows.entries()) {
        const memory = mode.memory[index]!;
        for (const side of row.first === 'baseline' ? order : [...order].reverse()) {
          row[side] = measure(
            { decide, grade },
            role,
            requests[index]!,
            row.taskDigest,
            side === 'proposed' ? candidate : mode.baseline,
            memory,
            deadlineMs,
          );
        }
        if (disturbed(row)) break;
      }
      return { id, ...summarizeReplay(rows) };
    },
  };
}

interface Reading {
  readonly status: 'measured' | 'missing' | 'timeout' | 'skipped';
  readonly passed?: boolean;
  readonly critical?: boolean;
  readonly ms?: number;
  readonly outputDigest?: string;
}

interface ReplayRow {
  readonly taskDigest: string;
  readonly family: string;
  readonly first: 'baseline' | 'proposed';
  readonly soloMs: number;
  baseline: Reading;
  mirror: Reading;
  proposed: Reading;
  readonly memoryDigest: string;
}

// Offline triage only. No verdict here authorizes release or replaces the final gate.
const limits = Object.freeze({ minGain: 0.05, maxSlowdown: 1.1, maxControlDrift: 1.05 });
function disturbed({ soloMs, baseline, mirror }: ReplayRow) {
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

function summarizeReplay(rows: ReplayRow[]) {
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
