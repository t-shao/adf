import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { BlobStore, FileLock } from '@adf/runtime/host';
import {
  executeWorkflowHost,
  type WorkflowOwner as Owner,
  WorkflowInspector,
} from '../workflow-host.js';
import { Workspace, type WorkspaceWriter } from '../workspace.js';
import type { Action, Dashboard, Grants, RunSummary } from './contracts.js';
import { compare, describePreset, detail, summarize, type ViewedRun } from './projection.js';

interface Binding {
  runId?: string;
  owner: Owner;
  base: Pick<RunSummary, 'id' | 'title' | 'profile' | 'updated'>;
}

function handle(runId: string) {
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
      return stat ? [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('.') : '-';
    })
    .join('/');
}

/** HTTP-facing catalog. Only summaries and executable fingerprints are cached. Actions recheck the run. */
export class Workbench {
  private readonly inspector = new WorkflowInspector();
  private readonly active = new Set<string>();
  private readonly comparisonScope = randomUUID();
  private readonly cache = new Map<string, { stamp: string; summary: RunSummary }>();
  private ids = new Map<string, string>();
  private readonly workspace?: Workspace;
  private readonly single?: Owner;
  constructor(
    scope: Workspace | Owner,
    readonly grants: Grants,
  ) {
    if (scope instanceof Workspace) this.workspace = scope;
    else this.single = scope;
  }

  get isSingle() {
    return Boolean(this.single);
  }

  private binding(id: string): Binding {
    if (this.single && id === 'current') return { owner: this.single, base: { id, title: '' } };
    if (!this.workspace) throw new RpcFault('run_not_found');
    const runId = this.ids.get(id) ?? this.workspace.runs().find(run => handle(run) === id);
    if (!runId) throw new RpcFault('run_not_found');
    const { owner, name, registeredAt } = this.workspace.binding(runId);
    return {
      owner,
      runId,
      base: { id, profile: name, title: this.workspace.profile(name).title, updated: registeredAt },
    };
  }

  private async inspect({ owner, runId, base }: Binding, history = false): Promise<ViewedRun> {
    const run = await this.inspector.read(owner, history);
    if (runId && runId !== run.status.runId) throw new RpcFault('run_not_found');
    const processing = this.active.has(base.id);
    const summary = summarize(
      run,
      base,
      processing || hasOwner(owner.dataDir),
      this.comparisonScope,
    );
    return { ...run, summary };
  }

  private async summary(binding: Binding): Promise<RunSummary> {
    const { base, owner } = binding;
    try {
      const version = `${base.profile}/${base.updated}/${stamp(owner)}`;
      const cached = this.cache.get(base.id);
      if (cached?.stamp === version) return cached.summary;
      const { summary } = await this.inspect(binding);
      if (
        [
          'target_met',
          'budget_exhausted',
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

  private access(): Dashboard['access'] {
    if (!Object.values(this.grants).some(Boolean)) return 'read';
    return this.workspace?.busy() ? 'busy' : 'write';
  }

  async dashboard(): Promise<Dashboard> {
    const workspace = this.workspace;
    const runs: RunSummary[] = [];
    if (workspace) {
      const ids = new Map(workspace.runs().map(runId => [handle(runId), runId]));
      this.ids = ids;
      for (const id of ids.keys()) {
        let binding: Binding;
        try {
          binding = this.binding(id);
        } catch {
          // Unregistered or malformed bindings never extend the browser's authority.
          ids.delete(id);
          continue;
        }
        runs.push(await this.summary(binding));
      }
      for (const id of this.cache.keys()) if (!this.ids.has(id)) this.cache.delete(id);
    } else runs.push(await this.summary(this.binding('current')));
    const presets = workspace
      ? [...workspace.profiles]
          .filter(([, profile]) => !profile.task || Object.keys(profile.task.inputs).length === 0)
          .map(([name, profile]) => describePreset(name, profile))
      : [];
    runs.sort(
      (left, right) =>
        (right.updated ?? '').localeCompare(left.updated ?? '') || left.id.localeCompare(right.id),
    );
    return { single: this.isSingle, access: this.access(), grants: this.grants, presets, runs };
  }

  /** Preserve the single-run response format without offering an already recorded decision again. */
  async singleStatus() {
    const { status, summary } = await this.inspect(this.binding('current'));
    if (summary.phase === 'waiting_approval' || !status.approval) return status;
    const { approval, ...rest } = status;
    return rest;
  }

  async read(id: string, history: boolean) {
    const binding = this.binding(id);
    const run = await this.inspect(binding, history);
    const canWrite = this.access() === 'write';
    const view = detail(run, this.grants);
    if (this.active.has(id) || !canWrite) {
      delete view.review;
      view.canResume = false;
    }
    if (!canWrite) view.canCancel = false;
    return view;
  }

  async compare(left: string, right: string) {
    if (left === right) throw new RpcFault('invalid_params');
    const first = await this.inspect(this.binding(left));
    const second = await this.inspect(this.binding(right));
    return compare(first, second);
  }

  async artifact(id: string, sha: string, limit: number) {
    const binding = this.binding(id);
    const view = detail(await this.inspect(binding), this.grants);
    const diagnosis = view.review && 'diagnosis' in view.review && view.review.diagnosis === sha;
    if (
      !(diagnosis && !this.active.has(id) && this.access() === 'write') &&
      !view.outputs.some(item => item.digest === sha)
    )
      throw new RpcFault('blob_not_found');
    return new BlobStore(binding.owner.dataDir, [], true).read(sha, limit);
  }

  async start(name: string, revision: string, key: string, accepted: (id: string) => void) {
    const workspace = this.workspace;
    if (!this.grants.run || !workspace) throw new RpcFault('invalid_params');
    const current = describePreset(name, workspace.profile(name));
    if (current.revision !== revision) throw new RpcFault('stale_conflict');
    let active: string | undefined;
    try {
      const result = await workspace.write(writer =>
        writer.submit(name, key, {
          revision,
          accepted: runId => {
            const id = handle(runId);
            active = id;
            this.ids.set(id, runId);
            this.active.add(id);
            accepted(id);
          },
        }),
      );
      if (!active) accepted(handle(result.runId));
    } finally {
      if (active) this.active.delete(active);
    }
  }

  async act(
    id: string,
    action: Exclude<Action, 'run'>,
    decision?: { approval: string; decision: 'approve' | 'reject'; key: string },
  ) {
    if (!this.grants[action]) throw new RpcFault('invalid_params');
    const binding = this.binding(id);
    const { owner, runId } = binding;
    const execute = async (writer?: WorkspaceWriter) => {
      if (action !== 'cancel' && this.active.has(id)) throw new RpcFault('driver_busy');
      const view = detail(await this.inspect(binding), this.grants);
      if (action === 'cancel') {
        if (!view.canCancel) throw new RpcFault('stale_conflict');
        return executeWorkflowHost({ ...owner, action });
      }
      if (this.active.has(id)) throw new RpcFault('driver_busy');
      this.active.add(id);
      try {
        if (action === 'resume' && view.canResume)
          return await executeWorkflowHost({ ...owner, action });
        if (action !== 'decide' || !decision || view.review?.approval !== decision.approval)
          throw new RpcFault('stale_conflict');
        const { approval, decision: outcome, key } = decision;
        if (writer && runId) return await writer.decide(runId, approval, outcome, key);
        return await executeWorkflowHost({ ...owner, action, approval, decision: outcome });
      } finally {
        this.active.delete(id);
      }
    };
    return this.workspace ? this.workspace.write(execute) : execute();
  }
}
