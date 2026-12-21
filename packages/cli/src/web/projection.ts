import { computeCanonicalDigest as digest } from '@adf/kernel';
import { commandRunner, generatorIds, reviewAgent } from '@adf/runtime/host';
import { templateInput } from '../templates/assets.js';
import { choice, object } from '../templates/validation.js';
import { parseWorkflowTemplate } from '../templates/workflow.js';
import {
  type WorkflowHostStatus,
  type WorkflowInspector,
  workflowOutputs,
} from '../workflow-host.js';
import { type Profile, profileFiles } from '../workspace.js';
import type {
  Comparison,
  Grants,
  Phase,
  Preset,
  Review,
  RunDetail,
  RunSummary,
} from './contracts.js';

function experience({ memory, memoryActivity }: WorkflowHostStatus) {
  if (!memory || !memoryActivity) return;
  return {
    partial: memoryActivity.partial,
    roles: Object.entries(memory.roles).map(([role, snapshot]) => ({
      role,
      entries: snapshot.entries,
      retrieval: snapshot.retrieval,
      suggestions: snapshot.suggestions,
      corrections: snapshot.corrections,
      ...memoryActivity.roles[role],
    })),
  };
}

export function inspectorSnapshot(status: WorkflowHostStatus) {
  const labels = { candidate: 'Candidate', report: 'Evaluation report', result: 'Result' };
  const memory = experience(status);
  return {
    workflow: status.workflow,
    status: status.status,
    executions: status.executions,
    ...(status.releases ? { releases: status.releases } : {}),
    ...(memory ? { memory } : {}),
    ...(status.nextStage ? { nextStage: status.nextStage } : {}),
    pendingApproval: 'approval' in status && Boolean(status.approval),
    ...('winner' in status && status.winner ? { score: status.winner.score } : {}),
    outputs: workflowOutputs(status).map(({ kind, ref }) => ({
      label: labels[kind],
      digest: ref.digest,
    })),
  };
}

export function availableApproval(status: WorkflowHostStatus): Review | undefined {
  if (!('approval' in status) || !status.approval?.id) return undefined;
  const { id, diagnosis, value } = status.approval;
  if (diagnosis) return { approval: id, diagnosis: diagnosis.digest };
  const runner = reviewAgent(value);
  if (!runner) return undefined;
  const preview = value as Record<string, unknown>;
  if (
    typeof preview.step !== 'string' ||
    typeof preview.model !== 'string' ||
    typeof preview.permissions !== 'string' ||
    typeof preview.prompt !== 'string' ||
    (preview.skills !== undefined &&
      (!Array.isArray(preview.skills) ||
        !preview.skills.every(item => typeof item === 'string'))) ||
    !Array.isArray(preview.inputs) ||
    !preview.inputs.every(item => typeof item === 'string') ||
    !Array.isArray(preview.memories) ||
    !preview.memories.every(item => typeof item === 'string')
  )
    return undefined;
  return {
    approval: id,
    agent: {
      runner,
      step: preview.step,
      model: preview.model,
      permissions: preview.permissions,
      prompt: preview.prompt,
      ...(preview.skills ? { skills: preview.skills as string[] } : {}),
      inputs: preview.inputs as string[],
      memories: preview.memories as string[],
    },
  };
}

/** Read only metadata from the owner template. Listing must not open Memory, resolve releases or read inputs. */
export function describePreset(name: string, profile: Profile): Preset {
  const { title, description } = profile;
  try {
    const { source, revision } = profileFiles(profile);
    const { raw, kind: workflow, maxIterations: limit } = parseWorkflowTemplate(source);
    const input = templateInput(raw.input, 'input').path ? 'file' : 'embedded';
    const names = workflow === 'compiler-opt' ? ['generator'] : ['diagnose', 'fix'];
    const roles = names.map(name => object(raw[name], name));
    const agents = roles.filter(
      role => choice(role.runner, 'runner', generatorIds) !== commandRunner.id,
    );
    if (
      agents.some(
        role =>
          typeof role.runner !== 'string' ||
          !Object.hasOwn(profile.runners, role.runner) ||
          profile.runners[role.runner]?.executable !== role.executable,
      )
    )
      return { name, title, description, issue: 'runner' };
    return {
      name,
      title,
      description,
      workflow,
      limit,
      input,
      agent: agents.length > 0,
      revision,
      ...(agents.some(role => role.memory !== undefined) ? { memory: true } : {}),
      ...(agents.some(role => role.release !== undefined) ? { pinned: true } : {}),
    };
  } catch {
    return { name, title, description, issue: 'configuration' };
  }
}

type Inspected = Awaited<ReturnType<WorkflowInspector['read']>>;
export interface ViewedRun extends Inspected {
  summary: RunSummary;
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
      if (status.workflow === 'compiler-opt' && !('consumed' in status && status.consumed))
        return inspection.error || !active ? 'interrupted' : 'publishing';
      return status.status;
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
  base: Pick<RunSummary, 'id' | 'title' | 'profile' | 'updated'>,
  active: boolean,
  scope: string,
): RunSummary {
  const { status, inspection } = run;
  const { at, next, iteration, limit, objective } = inspection;
  const current = phase(run, active);
  const stage = next ?? inspection.history?.events.at(-1)?.stage;
  const score =
    'winner' in status && Number.isFinite(status.winner?.score) ? status.winner?.score : undefined;
  const comparisonGroup =
    status.task?.reproducible !== false &&
    objective &&
    score !== undefined &&
    (current === 'target_met' || current === 'budget_exhausted')
      ? digest([
          scope,
          inspection.source,
          inspection.evaluator,
          objective.metric,
          objective.direction,
        ]).slice(0, 24)
      : undefined;
  return {
    ...base,
    workflow: status.workflow,
    phase: current,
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

export function detail(run: ViewedRun, grants: Grants): RunDetail {
  const { summary, status, inspection } = run;
  const { releases, executions } = status;
  const memory = experience(status);
  const review =
    grants.decide && summary.phase === 'waiting_approval' ? availableApproval(status) : undefined;
  const deliver =
    summary.phase === 'verified' ||
    summary.phase === 'budget_exhausted' ||
    summary.phase === 'target_met';
  return {
    ...summary,
    outputs: deliver
      ? workflowOutputs(status).map(({ kind, ref }) => ({ kind, digest: ref.digest }))
      : [],
    executions,
    canCancel:
      grants.cancel &&
      ['pending', 'waiting_approval', 'cancel_requested', 'cancel_needs_recovery'].includes(
        status.status,
      ),
    canResume: grants.resume && summary.phase === 'interrupted' && Boolean(inspection.next),
    ...(review ? { review } : {}),
    ...(memory ? { memory } : {}),
    ...(releases ? { releases } : {}),
    ...(inspection.history ? { history: inspection.history } : {}),
  };
}

/** Descriptive deltas only. Controlled experiments and acceptance are separate host operations. */
export function compare(left: ViewedRun, right: ViewedRun): Comparison {
  const same = {
    source: left.inspection.source === right.inspection.source,
    evaluator: left.inspection.evaluator === right.inspection.evaluator,
    definition: left.inspection.definition === right.inspection.definition,
    memory:
      left.status.memory || right.status.memory
        ? digest(left.status.memory?.roles ?? {}) === digest(right.status.memory?.roles ?? {})
        : null,
    releases:
      left.status.releases || right.status.releases
        ? digest(left.status.releases ?? {}) === digest(right.status.releases ?? {})
        : null,
  };
  const first = left.summary;
  const second = right.summary;
  const measured = (run: RunSummary) =>
    run.workflow === 'compiler-opt' &&
    (run.phase === 'target_met' || run.phase === 'budget_exhausted');
  const comparable =
    same.source &&
    left.status.task?.reproducible !== false &&
    right.status.task?.reproducible !== false &&
    same.evaluator &&
    measured(first) &&
    measured(second) &&
    first.objective &&
    first.objective.metric === second.objective?.metric &&
    first.objective.direction === second.objective.direction;
  const delta =
    comparable && first.score !== undefined && second.score !== undefined
      ? second.score - first.score
      : undefined;
  return {
    left: first,
    right: second,
    same,
    ...(delta !== undefined && Number.isFinite(delta) ? { delta } : {}),
  };
}
