import { RpcFault } from '@adf/protocol';
import { BlobStore } from '@adf/runtime/host';
import { handle, RunCatalog } from '../analysis/catalog.js';
import { listViews, readView, saveView } from '../analysis/views.js';
import { forkRequest } from '../exploration.js';
import { readLearning, reviseFeedback } from '../improvement/memory.js';
import { readChange } from '../improvement/releases.js';
import { type ValidationPlan, Validations } from '../improvement/validation.js';
import {
  executeWorkflowHost,
  type WorkflowOwner as Owner,
  suggestWorkflow,
} from '../workflow-host.js';
import { publishedRound } from '../workflow-inspection.js';
import { type Profile, submissionId, Workspace, type WorkspaceWriter } from '../workspace.js';
import type { Action, Dashboard, Grants } from './contracts.js';
import { RecordedRuns, type WorkflowHistory } from './history.js';
import type { ExplorationSubmitter } from './launch.js';
import { compare, describePreset, detail } from './projection.js';
import { previewCatalog, type WorkflowPreviewSource } from './workflows.js';

function usesPresetInput(profile: Profile) {
  return !profile.task || Object.keys(profile.task.inputs).length === 0;
}

export interface WorkbenchSources {
  previews?: readonly WorkflowPreviewSource[];
  histories?: readonly WorkflowHistory[];
}

export class Workbench {
  readonly workflows: ReturnType<typeof previewCatalog>;
  private readonly recorded: RecordedRuns;
  private readonly active = new Set<string>();
  private readonly catalog: RunCatalog;
  private readonly workspace?: Workspace;
  private readonly validations?: Validations;
  constructor(
    scope: Workspace | Owner,
    readonly grants: Grants,
    private readonly submitter?: ExplorationSubmitter,
    plans: readonly ValidationPlan[] = [],
    { previews = [], histories = [] }: WorkbenchSources = {},
  ) {
    if (histories.length && !(scope instanceof Workspace))
      throw new Error('History registration requires a workspace');
    this.recorded = new RecordedRuns(histories);
    this.workflows = previewCatalog([...(scope.workflows?.previews() ?? []), ...previews]);
    this.catalog = new RunCatalog(scope, this.active);
    if (scope instanceof Workspace) {
      this.workspace = scope;
      if (grants.rsi && grants.memory) this.validations = new Validations(scope, plans);
    }
  }
  get isSingle() {
    return this.catalog.isSingle;
  }

  learning(query: Record<string, unknown>) {
    if (!this.workspace || !this.grants.memory) throw new RpcFault('invalid_params');
    return readLearning(this.workspace, this.catalog, query, this.validations);
  }

  async change(query: Record<string, unknown>) {
    if (!this.workspace || !this.validations) throw new RpcFault('invalid_params');
    return readChange(this.workspace, this.validations, this.catalog, query);
  }

  validate(body: Record<string, unknown>) {
    if (!this.validations || !this.grants.validate) throw new RpcFault('invalid_params');
    return this.validations.validate(body);
  }

  decide(body: Record<string, unknown>) {
    if (!this.validations || !this.grants.publish) throw new RpcFault('invalid_params');
    return this.validations.decide(body);
  }

  feedback(change: Record<string, unknown>) {
    if (!this.workspace || !this.grants.memory || !this.grants.feedback)
      throw new RpcFault('invalid_params');
    return reviseFeedback(this.workspace, change);
  }

  analyze(raw: unknown, pair?: unknown) {
    return this.catalog.analyze(readView(raw), pair);
  }

  saveView(raw: unknown) {
    if (!this.grants.views || !this.workspace) throw new RpcFault('invalid_params');
    return saveView(this.workspace.root, raw, true);
  }
  private access(): Dashboard['access'] {
    if (
      !Object.entries(this.grants).some(
        ([key, enabled]) => key !== 'memory' && key !== 'rsi' && enabled,
      )
    )
      return 'read';
    return this.workspace?.busy() ? 'busy' : 'write';
  }

  async dashboard(): Promise<Dashboard> {
    const workspace = this.workspace;
    const profiles = workspace?.currentProfiles();
    const runs = await this.catalog.summaries(profiles);
    if (this.recorded.summaries.length) {
      runs.push(...this.recorded.summaries);
      runs.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''));
    }
    const views = workspace ? listViews(workspace.root) : [];
    const presets = profiles
      ? [...profiles]
          .filter(([, profile]) => usesPresetInput(profile))
          .map(([name, profile]) => describePreset(name, profile, workspace?.workflows))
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
    if (id.startsWith('h')) return this.recorded.read(id, history);
    const binding = this.catalog.binding(id);
    const run = await this.catalog.inspect(binding, history);
    const canWrite = this.access() === 'write';
    const view = detail(run, this.grants);
    if (this.active.has(id) || !canWrite) {
      delete view.review;
      view.canResume = false;
    }
    if (!canWrite) view.canCancel = false;
    const scope = run.status.task?.explore;
    if (
      canWrite &&
      this.grants.explore &&
      this.submitter &&
      scope &&
      view.history?.rounds?.length &&
      !view.history.partial
    )
      view.explore = scope;
    return view;
  }

  async explore(id: string, body: Record<string, unknown>) {
    if (!this.grants.explore || !this.submitter || !this.workspace)
      throw new RpcFault('invalid_params');
    const { runId } = this.catalog.binding(id);
    if (!runId) throw new RpcFault('run_not_found');
    const { key, ...rest } = body;
    if (
      typeof key !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(key) ||
      Object.keys(rest).some(field => !['mode', 'budget', 'round', 'guidance'].includes(field))
    )
      throw new RpcFault('invalid_params');
    const request = forkRequest({ ...rest, runId, idempotencyKey: `web/v1/${key}` });
    const view = await this.read(id, true);
    if (
      !view.explore?.modes.includes(request.mode) ||
      !view.history?.rounds?.some(row => row.round === request.round)
    )
      throw new RpcFault('stale_conflict');
    if (
      (request.budget && request.budget.rounds > view.explore.maxRounds) ||
      (request.guidance &&
        (!this.grants.guidance ||
          !view.guidance ||
          (request.guidance.role && !view.guidance.roles.includes(request.guidance.role))))
    )
      throw new RpcFault('invalid_params');
    const result = await this.submitter(request);
    if (result === 'queued') return { queued: true as const };
    const child = submissionId(request.idempotencyKey);
    this.workspace.binding(child);
    return { id: handle(child) };
  }

  async suggest(id: string, key: string, text: string, role?: string) {
    if (!this.grants.guidance) throw new RpcFault('invalid_params');
    const { owner } = this.catalog.binding(id);
    return suggestWorkflow(owner, { key, text, ...(role !== undefined ? { role } : {}) });
  }

  async compare(left: string, right: string) {
    if (left === right) throw new RpcFault('invalid_params');
    if (left.startsWith('h') || right.startsWith('h')) return this.recorded.compare(left, right);
    const first = await this.catalog.inspect(this.catalog.binding(left), true);
    const second = await this.catalog.inspect(this.catalog.binding(right), true);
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

  async start(
    name: string,
    revision: string,
    key: string,
    accepted: (id: string) => void,
    source?: string,
  ) {
    const workspace = this.workspace;
    if (!this.grants.run || !workspace) throw new RpcFault('invalid_params');
    const profile = workspace.profile(name);
    if (!usesPresetInput(profile)) throw new RpcFault('invalid_params');
    const current = describePreset(name, profile, workspace?.workflows);
    if (current.revision !== revision) throw new RpcFault('stale_conflict');
    const rerunOf = source === undefined ? undefined : this.catalog.binding(source).runId;
    if (source && !rerunOf) throw new RpcFault('run_not_found');
    let active: string | undefined;
    try {
      const result = await workspace.write(writer =>
        writer.submit(name, key, {
          revision,
          ...(rerunOf ? { rerunOf } : {}),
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
