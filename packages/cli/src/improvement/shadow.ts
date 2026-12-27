import { createHash } from 'node:crypto';
import { canonicalJson, computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import type { AssetChange, BlobStore, MemoryRun, ProjectRsi } from '@adf/runtime/host';
import {
  type LearningReplay,
  type Lesson,
  type ReplayArm,
  withLearningMemory,
} from './shadow-memory.js';
import {
  disturbed,
  limits,
  type Reading,
  type ReplayRow,
  summarizeReplay,
} from './shadow-summary.js';
import type { ValidationPlan } from './validation.js';

type Plan = Pick<ValidationPlan, 'profile' | 'role' | 'revision' | 'split' | 'change'>;

export interface ShadowWindow {
  /** Selection inputs in their registered order. External responses are pre-decision snapshots. */
  readonly requests: readonly { input: string; external: string; soloMs: number }[];
  /** Recorded service time in a deterministic replay. No live dispatch or wall-clock timer. */
  readonly deadlineMs: number;
  readonly mode:
    | LearningReplay
    | {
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
  learn?: (
    policyDigest: string,
    event: { input: string; output: string; passed: boolean },
  ) => Lesson | undefined;
}

const identifier = (value: string) => /^[a-f0-9]{64}$/.test(value);
const positive = (value: number) => Number.isFinite(value) && value > 0;
const skipped: Reading = Object.freeze({ status: 'skipped' });
type Request = ShadowWindow['requests'][number];
type Event = { input: string; output: string; passed: boolean };

function measure(
  host: ShadowHost,
  role: string,
  request: Request,
  task: string,
  asset: AssetChange,
  memory: MemoryRun,
  deadline: number,
): { reading: Reading; event?: Event } {
  const missing = { reading: { status: 'missing' } as const };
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
    if (data.ms > deadline) return { reading: { status: 'timeout', ms: data.ms } as const };
    const { passed, critical = false } = host.grade(task, data.output);
    if (typeof passed !== 'boolean' || typeof critical !== 'boolean') return missing;
    const reading: Reading = {
      status: 'measured',
      ms: data.ms,
      passed,
      critical,
      outputDigest: digest(data.output),
    };
    return { reading, event: { input: request.input, output: data.output, passed } };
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
    const memory = mode.kind === 'fixed' ? mode.memory[index] : undefined;
    if (mode.kind === 'fixed' && (!memory?.readOnly || !memory.manifest.snapshots[role]))
      throw new Error('Expected a read-only pre-decision snapshot');
    const count = counts.get(family)!;
    counts.set(family, count + 1);
    const first: ReplayArm = count % 2 ? 'proposed' : 'baseline';
    return {
      taskDigest,
      family,
      first,
      soloMs,
      externalDigest: digest(external),
      ...(memory && { memoryDigest: memory.manifest.snapshots[role] }),
    };
  });
}

async function runWindow(
  rows: ReplayRow[],
  settings: ShadowWindow & { role: string; candidate: AssetChange; host: ShadowHost },
  before?: (side: ReplayArm, task: string) => Promise<MemoryRun>,
) {
  const { requests, role, candidate, mode, deadlineMs: deadline, host } = settings;
  if (mode.kind === 'learning' && !host.learn) throw new Error('Missing offline learning policy');
  for (const [index, row] of rows.entries()) {
    const { taskDigest } = row;
    const baseline =
      mode.kind === 'fixed' ? mode.memory[index]! : await before!('baseline', taskDigest);
    const proposed = mode.kind === 'fixed' ? baseline : await before!('proposed', taskDigest);
    const snapshots = {
      baseline: baseline.manifest.snapshots[role]!,
      proposed: proposed.manifest.snapshots[role]!,
    };
    if (index === 0 && snapshots.baseline !== snapshots.proposed)
      throw new Error('Different initial Memory');
    row.snapshots = snapshots;
    const request = requests[index]!;
    const initial = mode.kind === 'fixed' ? mode.baseline : candidate;
    const events: Partial<Record<ReplayArm, Event>> = {};
    // Reuse A as one side of A/A. Separate sessions reset recall budgets for every read.
    const order = ['mirror', 'baseline', 'proposed'] as const;
    for (const side of row.first === 'baseline' ? order : [...order].reverse()) {
      const { reading, event } = measure(
        host,
        role,
        request,
        taskDigest,
        side === 'proposed' ? candidate : initial,
        side === 'proposed' ? proposed : baseline,
        deadline,
      );
      row[side] = reading;
      if (side !== 'mirror' && event) events[side] = event;
    }
    if (disturbed(row)) break;
    if (
      mode.kind === 'learning' &&
      events.baseline &&
      events.proposed &&
      row.mirror.status === 'measured'
    ) {
      // No arm can see the current result until both have decided. Mirror never writes.
      for (const side of ['baseline', 'proposed'] as const) {
        const event = events[side]!;
        const note = host.learn!(mode[side], { ...event });
        if (!note) continue;
        const { fact, summary } = note;
        await (side === 'baseline' ? baseline : proposed).observe(role, {
          fact,
          summary,
          reportDigest: digest([taskDigest, event]),
        });
      }
    }
  }
  return summarizeReplay(rows);
}

/** Offline selection-only experiment. The owner retains the returned CAS id before calling run.
 * It commits the full denominator, order, policy and inputs even if the process later stops. */
export async function prepareShadowReplay(
  rsi: Pick<ProjectRsi, 'registerSplit'>,
  blobs: BlobStore,
  plan: Plan,
  window: ShadowWindow,
  functions: ShadowHost,
) {
  const { decide, grade, learn } = functions;
  const host: ShadowHost = { decide, grade, ...(learn && { learn }) };
  const { role, profile, revision } = plan;
  const split = plan.split && normalizeJsonValue(plan.split);
  const candidate = normalizeJsonValue(plan.change);
  const requests = normalizeJsonValue(window.requests);
  const { deadlineMs } = window;
  if (
    !split ||
    !split.selection.length ||
    requests.length !== split.selection.length ||
    !identifier(revision) ||
    !positive(deadlineMs)
  )
    throw new Error('Expected a frozen selection window');
  const mode =
    window.mode.kind === 'fixed'
      ? {
          kind: 'fixed' as const,
          baseline: normalizeJsonValue(window.mode.baseline),
          memory: [...window.mode.memory],
        }
      : normalizeJsonValue(window.mode);
  if (mode.kind === 'fixed') {
    if (
      mode.memory.length !== requests.length ||
      mode.baseline.kind !== candidate.kind ||
      (mode.baseline.kind === 'skill' &&
        candidate.kind === 'skill' &&
        mode.baseline.id !== candidate.id)
    )
      throw new Error('Expected one fixed asset and a snapshot for each request');
  } else if (
    mode.kind !== 'learning' ||
    mode.target.role !== role ||
    !identifier(mode.baseline) ||
    !identifier(mode.proposed)
  )
    throw new Error('Expected two frozen learning policies');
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
    policy: digest(mode.kind === 'fixed' ? mode.baseline : mode),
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
      const settings = { requests, role, candidate, mode, deadlineMs, host };
      const result =
        mode.kind === 'fixed'
          ? await runWindow(rows, settings)
          : await withLearningMemory(mode, memory => runWindow(rows, settings, memory.before));
      return { id, ...result };
    },
  };
}
