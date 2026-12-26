import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { FileLock, type RoundEvidence, type RoundSource } from '@adf/runtime/host';
import { type WorkflowOwner as Owner, WorkflowInspector } from '../workflow-host.js';
import { Workspace } from '../workspace.js';
import { analyze, type Observation } from './ability.js';
import { metricUnit, query, type View } from './model.js';
import { pairingIdentity } from './paired.js';
import type { Phase, ReportLink, RunSummary } from './run.js';

type Inspected = Awaited<ReturnType<WorkflowInspector['read']>>;
type ViewedRun = Inspected & { summary: RunSummary };
interface Binding {
  runId?: string;
  owner: Owner;
  base: Pick<RunSummary, 'id' | 'title' | 'profile' | 'updated' | 'registered' | 'rerunOf'>;
}

/** Match exact verification attempts. Digest-only legacy sources must be unique. */
export function indexReports(
  rounds: RoundEvidence[],
  metric?: string,
  sources?: ReadonlyMap<number, RoundSource>,
  delivered = false,
) {
  const index = new Map<string, ReportLink | undefined>();
  const winner = delivered ? rounds.findLast(round => round.selected) : undefined;
  const add = (key: string, link: ReportLink) => index.set(key, index.has(key) ? undefined : link);
  for (const item of rounds) {
    const source = sources?.get(item.round) ?? item.source;
    const report = source?.reportDigest ?? item.report;
    if (!report || (item.report && item.report !== report) || item.verdict === 'aborted') continue;
    const score = metric ? item.metrics?.[metric] : undefined;
    const link: ReportLink = {
      round: item.round,
      passed: item.verdict === 'passed',
      ...(winner === item && { delivered: true }),
      ...(score !== undefined ? { score } : {}),
      ...(item.strategy ? { strategy: item.strategy } : {}),
    };
    add(report, link);
    if (source) add(JSON.stringify([source.attemptId, report]), link);
  }
  return {
    get(report: string, attemptId?: string) {
      return index.get(attemptId === undefined ? report : JSON.stringify([attemptId, report]));
    },
  };
}

export function handle(runId: string) {
  return digest(['workbench/run/v1', runId]).slice(0, 24);
}

function hasOwner(directory: string) {
  try {
    const lock = FileLock.tryAcquire(join(directory, 'host.lock'), false);
    lock?.release();
    return !lock;
  } catch {
    return false;
  }
}

function stamp(owner: Owner) {
  const files = [
    'workflow-manifest.json',
    'graph.sqlite',
    'graph.sqlite-wal',
    'receipts.sqlite',
    'receipts.sqlite-wal',
  ];
  return [
    ...files.map(name => join(owner.dataDir, name)),
    owner.policyPath,
    ...Object.values(owner.runners ?? {}).map(runner => runner.executable),
  ]
    .map(file => {
      const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
      // Opening an idle SQLite database for inspection can create an empty WAL.
      // No page is committed until it contains a frame. Keep tracking the main database.
      if (file.endsWith('.sqlite-wal') && stat?.size === 0n) return '-';
      return stat ? [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('.') : '-';
    })
    .join('/');
}

function phase({ status, inspection }: Inspected, active: boolean): Phase {
  switch (status.status) {
    case 'waiting_approval':
    case 'pending':
      if (active) return 'pending';
      if (status.status === 'waiting_approval' && !inspection.decisionRecorded)
        return 'waiting_approval';
      if (['not_confirmed', 'needs_recovery'].includes(status.executions.entries[0] ?? ''))
        return 'uncertain';
      return 'interrupted';
    case 'budget_exhausted':
    case 'target_met':
      if (
        ('delivery' in status && status.delivery?.state === 'running') ||
        (!status.task && inspection.objective && !('consumed' in status && status.consumed))
      )
        return inspection.error || !active ? 'interrupted' : 'publishing';
      return status.status;
    case 'completed':
    case 'verified':
    case 'no_valid_candidate':
    case 'rejected':
    case 'aborted':
    case 'cancel_requested':
    case 'cancel_needs_recovery':
    case 'cancelled':
      return status.status;
    default:
      return 'unavailable';
  }
}

export function summarize(
  run: Inspected,
  base: Pick<RunSummary, 'id' | 'title' | 'profile' | 'updated' | 'registered' | 'rerunOf'>,
  active: boolean,
  scope: string,
): RunSummary {
  const { status, inspection } = run;
  const { at, next, iteration, limit, objective } = inspection;
  const current = phase(run, active);
  const stage = next ?? inspection.history?.events.at(-1)?.stage;
  // Before task envelopes, a published winner or a verified repair was the delivery receipt.
  const delivery =
    'delivery' in status && status.delivery
      ? status.delivery.state
      : !status.task && (current === 'verified' || ('consumed' in status && status.consumed))
        ? 'delivered'
        : undefined;
  const metrics = 'delivery' in status ? status.delivery?.metrics : undefined;
  const score =
    'winner' in status && Number.isFinite(status.winner?.score)
      ? status.winner?.score
      : objective
        ? metrics?.[objective.metric]
        : undefined;
  const comparisonGroup =
    status.task?.reproducible !== false &&
    inspection.metric !== null &&
    objective &&
    score !== undefined &&
    delivery === 'delivered'
      ? digest([
          scope,
          status.workflow,
          inspection.source,
          inspection.evaluator,
          objective.metric,
          objective.direction,
          metricUnit(status.task ?? {}, objective.metric) ?? null,
          ...(inspection.metric ? [pairingIdentity(inspection.metric)] : []),
        ]).slice(0, 24)
      : undefined;
  return {
    ...base,
    ...('strategy' in status && status.strategy
      ? {
          strategy: Array.from(status.strategy.text).slice(0, 120).join(''),
          strategySource: status.strategy.source,
        }
      : {}),
    ...(status.task
      ? {
          metadata: status.task.metadata,
          reproducible: status.task.reproducible,
          revision: status.task.revision,
          ...(status.task.origin
            ? {
                origin: {
                  parent: handle(status.task.origin.runId),
                  round: status.task.origin.round,
                  mode: status.task.origin.mode,
                  offset: status.task.origin.offset,
                },
              }
            : {}),
          ...(status.task.labels ? { labels: status.task.labels } : {}),
        }
      : {}),
    ...('delivery' in status && status.delivery?.targetMet !== undefined
      ? { targetMet: status.delivery.targetMet }
      : {}),
    ...('winner' in status &&
    status.winner?.evaluation?.metrics &&
    'consumed' in status &&
    status.consumed
      ? { metrics: status.winner.evaluation.metrics }
      : {}),
    ...(metrics && { metrics }),
    ...(inspection.activity && { activity: inspection.activity }),
    workflow: status.workflow,
    phase: current,
    ...(delivery ? { delivery } : {}),
    ...(inspection.decisionRecorded ? { decisionRecorded: true } : {}),
    iteration,
    limit,
    ...(stage ? { stage } : {}),
    ...(at ? { updated: at } : {}),
    ...(objective ? { objective } : {}),
    ...(score === undefined ? {} : { score }),
    ...(comparisonGroup ? { comparisonGroup } : {}),
  };
}

/** Read snapshots only. Never acquire a long-lived execution lock or interpret a workflow. */
export class RunCatalog {
  private readonly inspector = new WorkflowInspector();
  private readonly comparisonScope = randomUUID();
  private readonly cache = new Map<string, { stamp: string; summary: RunSummary }>();
  private readonly reports = new WeakMap<RunSummary, ReturnType<typeof indexReports>>();
  private readonly memoryRuns = new WeakMap<
    RunSummary,
    NonNullable<Inspected['status']['memory']> & { domain: string }
  >();
  private readonly evidence = new WeakMap<RunSummary, Omit<Observation, 'run'>>();
  private ids = new Map<string, string>();
  private readonly workspace?: Workspace;
  private readonly single?: Owner;
  constructor(
    scope: Workspace | Owner,
    private readonly active: ReadonlySet<string> = new Set(),
  ) {
    if (scope instanceof Workspace) this.workspace = scope;
    else this.single = scope;
  }

  get isSingle() {
    return Boolean(this.single);
  }

  binding(id: string, profiles = this.workspace?.currentProfiles()): Binding {
    if (this.single && id === 'current') return { owner: this.single, base: { id, title: '' } };
    if (!this.workspace) throw new RpcFault('run_not_found');
    const runId = this.ids.get(id) ?? this.workspace.runs().find(run => handle(run) === id);
    if (!runId) throw new RpcFault('run_not_found');
    const { owner, name, title, registeredAt } = this.workspace.binding(runId, profiles);
    const parent = this.workspace.rerunSource(runId, name, profiles);
    return {
      owner,
      runId,
      base: {
        id,
        profile: name,
        ...(parent ? { rerunOf: handle(parent) } : {}),
        title,
        updated: registeredAt,
        registered: registeredAt,
      },
    };
  }

  async inspect({ owner, runId, base }: Binding, history = false): Promise<ViewedRun> {
    const run = await this.inspector.read(owner, history);
    if (runId && runId !== run.status.runId) throw new RpcFault('run_not_found');
    const processing = this.active.has(base.id);
    const summary = summarize(
      run,
      base,
      processing || hasOwner(owner.dataDir),
      this.comparisonScope,
    );
    const { inspection, status } = run;
    if (status.memory && inspection.memoryDomain)
      this.memoryRuns.set(summary, { ...status.memory, domain: inspection.memoryDomain });
    if (status.task)
      this.evidence.set(summary, {
        ...(inspection.conditions
          ? { conditions: inspection.conditions, factors: inspection.factors }
          : {}),
        ...(inspection.objective ? { objective: inspection.objective } : {}),
        ...(inspection.launches ? { launches: inspection.launches } : {}),
        ...(status.guidance
          ? {
              advice: status.guidance.messages.map(({ state, call }) => ({
                state,
                ...(call ? { call } : {}),
              })),
            }
          : {}),
      });
    return { ...run, summary };
  }

  private async summary(binding: Binding): Promise<RunSummary> {
    const { base, owner } = binding;
    try {
      const version = JSON.stringify([
        base.profile,
        base.title,
        base.updated,
        owner.publishEvidence,
        stamp(owner),
      ]);
      const cached = this.cache.get(base.id);
      // Idle approvals stay stable until a writer takes ownership or a receipt changes.
      // Never reuse the review body or grants. Details and actions read the run directly.
      if (
        cached?.stamp === version &&
        cached.summary.rerunOf === base.rerunOf &&
        (cached.summary.phase !== 'waiting_approval' ||
          (!this.active.has(base.id) && !hasOwner(owner.dataDir)))
      )
        return cached.summary;
      const { summary } = await this.inspect(binding);
      if (
        [
          'waiting_approval',
          'target_met',
          'budget_exhausted',
          'completed',
          'verified',
          'cancelled',
          'no_valid_candidate',
          'rejected',
          'aborted',
        ].includes(summary.phase)
      ) {
        this.cache.set(base.id, { stamp: version, summary });
      }
      return summary;
    } catch {
      if (this.active.has(base.id) || hasOwner(owner.dataDir))
        return { ...base, phase: 'starting' };
      const missingState = !existsSync(join(owner.dataDir, 'workflow-manifest.json'));
      return { ...base, phase: 'unavailable', ...(missingState ? { missingState } : {}) };
    }
  }

  async summaries(profiles = this.workspace?.currentProfiles()) {
    const workspace = this.workspace;
    const runs: RunSummary[] = [];
    if (workspace) {
      const ids = new Map(workspace.runs().map(runId => [handle(runId), runId]));
      this.ids = ids;
      for (const id of ids.keys()) {
        let binding: Binding;
        try {
          binding = this.binding(id, profiles);
        } catch {
          // Unregistered or malformed bindings never extend the browser's authority.
          ids.delete(id);
          continue;
        }
        runs.push(await this.summary(binding));
      }
      for (const id of this.cache.keys()) if (!this.ids.has(id)) this.cache.delete(id);
    } else runs.push(await this.summary(this.binding('current')));
    runs.sort(
      (left, right) =>
        (right.updated ?? '').localeCompare(left.updated ?? '') || left.id.localeCompare(right.id),
    );
    return runs;
  }

  memoryCatalog(
    id: string,
    role: string,
    identity: string,
  ): ReturnType<WorkflowInspector['catalog']> {
    return this.inspector.catalog(this.binding(id).owner, role, identity);
  }

  /** Only called for origins visible on the current learning page. Same grants as run detail. */
  async reportLinks(id: string) {
    const current = this.cache.get(id)?.summary;
    const saved = current && this.reports.get(current);
    if (saved) return saved;
    try {
      const { inspection, summary } = await this.inspect(this.binding(id), true);
      if (!inspection.history || inspection.history.partial) return;
      const links = indexReports(
        inspection.history.rounds ?? [],
        inspection.objective?.metric,
        inspection.sources,
        summary.delivery === 'delivered',
      );
      if (current) this.reports.set(current, links);
      return links;
    } catch {
      // A missing source must not hide the frozen catalog or imply a match.
      return;
    }
  }

  /** Keep private snapshot references off the general dashboard. Newest runs come first. */
  async memoryIndex({
    owner,
    scope,
  }: {
    owner: { project: string; directory: string };
    scope: { role: string; workflow: string };
  }) {
    const domain = digest([owner.project, owner.directory]);
    const ambiguous = new Set<string>();
    const origins = new Map<string, string>();
    const snapshots = [];
    for (const summary of await this.summaries()) {
      const memory = this.memoryRuns.get(summary);
      if (
        !memory ||
        memory.domain !== domain ||
        summary.workflow !== scope.workflow ||
        !Object.hasOwn(memory.roles, scope.role)
      )
        continue;
      if (origins.has(memory.runId)) ambiguous.add(memory.runId);
      origins.set(memory.runId, summary.id);
      snapshots.push({
        run: summary.id,
        profile: summary.profile,
        workflow: summary.workflow,
        roles: memory.roles,
      });
    }
    for (const id of ambiguous) origins.delete(id);
    return { origins, snapshots };
  }

  async analyze(view: View, pair?: unknown) {
    if (!this.workspace) throw new RpcFault('invalid_params');
    const summaries = await this.summaries();
    const unavailable = new Set(
      summaries.filter(run => run.phase === 'unavailable').map(run => this.ids.get(run.id)!),
    );
    const { order, recovered } = this.workspace.submissionHistory(unavailable);
    const position = new Map(order.map((id, index) => [handle(id), index]));
    summaries.sort((a, b) => (position.get(a.id) ?? -1) - (position.get(b.id) ?? -1));
    const observations = summaries.map((run): Observation => {
      const previous = recovered.get(this.ids.get(run.id)!)?.task;
      if (previous) {
        return {
          run: {
            ...run,
            missingState: false,
            metadata: previous.metadata,
            revision: previous.revision,
            ...(previous.origin
              ? { origin: { ...previous.origin, parent: handle(previous.origin.runId) } }
              : {}),
          },
        };
      }
      return { run, ...(position.has(run.id) ? this.evidence.get(run) : {}) };
    });
    return analyze(
      observations,
      view,
      async (id, call) => {
        try {
          return await this.inspector.beforeGuidance(this.binding(id).owner, call);
        } catch {
          return;
        }
      },
      pair,
    );
  }

  async clientAnalysis(view: View, pair?: unknown) {
    const report = await this.analyze(view, pair);
    for (const sample of report.comparison?.samples ?? []) {
      for (const result of [sample.baseline, sample.proposed])
        result.id = this.ids.get(result.id) ?? result.id;
    }
    return report;
  }

  async clientResults(view: View, offset: number, limit: number) {
    // Use the same tie-breaker as the browser before returning stable request IDs.
    const result = query(await this.summaries(), view, offset, limit);
    for (const row of result.rows) row.id = this.ids.get(row.id) ?? row.id;
    return result;
  }
}
