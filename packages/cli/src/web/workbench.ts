import { RpcFault } from '@adf/protocol';
import { BlobStore } from '@adf/runtime/host';
import { handle, RunCatalog } from '../analysis/catalog.js';
import { listViews, saveView } from '../analysis/views.js';
import {
  executeWorkflowHost,
  type WorkflowOwner as Owner,
  suggestWorkflow,
} from '../workflow-host.js';
import { publishedRound } from '../workflow-inspection.js';
import { Workspace, type WorkspaceWriter } from '../workspace.js';
import type { Action, Dashboard, Grants } from './contracts.js';
import { compare, describePreset, detail } from './projection.js';

export class Workbench {
  private readonly active = new Set<string>();
  private readonly catalog: RunCatalog;
  private readonly workspace?: Workspace;
  constructor(
    scope: Workspace | Owner,
    readonly grants: Grants,
  ) {
    this.catalog = new RunCatalog(scope, this.active);
    if (scope instanceof Workspace) this.workspace = scope;
  }
  get isSingle() {
    return this.catalog.isSingle;
  }

  saveView(raw: unknown) {
    if (!this.grants.views || !this.workspace) throw new RpcFault('invalid_params');
    return saveView(this.workspace.root, raw, true);
  }
  private access(): Dashboard['access'] {
    if (!Object.values(this.grants).some(Boolean)) return 'read';
    return this.workspace?.busy() ? 'busy' : 'write';
  }

  async dashboard(): Promise<Dashboard> {
    const workspace = this.workspace;
    const runs = await this.catalog.summaries();
    const views = workspace ? listViews(workspace.root) : [];
    const presets = workspace
      ? [...workspace.profiles]
          .filter(([, profile]) => !profile.task || Object.keys(profile.task.inputs).length === 0)
          .map(([name, profile]) => describePreset(name, profile))
      : [];
    return {
      single: this.isSingle,
      access: this.access(),
      grants: this.grants,
      presets,
      runs,
      ...(views.length ? { views } : {}),
    };
  }

  /** Preserve the single-run response format without offering an already recorded decision again. */
  async singleStatus() {
    const { status, summary } = await this.catalog.inspect(this.catalog.binding('current'));
    if (summary.phase === 'waiting_approval' || !status.approval) return status;
    const { approval, ...rest } = status;
    return rest;
  }

  async read(id: string, history: boolean) {
    const binding = this.catalog.binding(id);
    const run = await this.catalog.inspect(binding, history);
    const canWrite = this.access() === 'write';
    const view = detail(run, this.grants);
    if (this.active.has(id) || !canWrite) {
      delete view.review;
      view.canResume = false;
    }
    if (!canWrite) view.canCancel = false;
    return view;
  }

  async suggest(id: string, key: string, text: string, role?: string) {
    if (!this.grants.guidance) throw new RpcFault('invalid_params');
    const { owner } = this.catalog.binding(id);
    return suggestWorkflow(owner, { key, text, ...(role !== undefined ? { role } : {}) });
  }

  async compare(left: string, right: string) {
    if (left === right) throw new RpcFault('invalid_params');
    const first = await this.catalog.inspect(this.catalog.binding(left));
    const second = await this.catalog.inspect(this.catalog.binding(right));
    return compare(first, second);
  }

  async artifact(id: string, sha: string, limit: number) {
    const binding = this.catalog.binding(id);
    const view = detail(await this.catalog.inspect(binding), this.grants);
    const diagnosis = view.review && 'diagnosis' in view.review && view.review.diagnosis === sha;
    if (
      !(diagnosis && !this.active.has(id) && this.access() === 'write') &&
      !view.outputs.some(item => item.digest === sha) &&
      !publishedRound((await this.catalog.inspect(binding, true)).inspection.history, sha)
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
    const binding = this.catalog.binding(id);
    const { owner, runId } = binding;
    const execute = async (writer?: WorkspaceWriter) => {
      if (action !== 'cancel' && this.active.has(id)) throw new RpcFault('driver_busy');
      const view = detail(await this.catalog.inspect(binding), this.grants);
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
