import { computeCanonicalDigest as digest } from '@adf/kernel';
import { commandRunner, evaluationRunner, generatorIds, reviewAgent } from '@adf/runtime/host';
import { metricUnit, outcome } from '../analysis/model.js';
import { historyTrend } from '../analysis/trend.js';
import { TemplateAssets, templateInput } from '../templates/assets.js';
import { presetBindings, runBindings } from '../templates/inspection.js';
import { finalGeneration, parseWorkflowTemplate } from '../templates/registry.js';
import { choice, object } from '../templates/validation.js';
import {
  type WorkflowHostStatus,
  type WorkflowInspector,
  workflowOutputs,
} from '../workflow-host.js';
import { publicReview } from '../workflows/execution.js';
import type { WorkflowRegistry } from '../workflows/registry.js';
import { type Profile, profileFiles } from '../workspace.js';
import type { Comparison, Grants, Preset, Review, RunDetail, RunSummary } from './contracts.js';
import { matchedObservations } from './observations.js';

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
    outputs: workflowOutputs(status).map(({ kind, ref, name }) => ({
      label: name ?? labels[kind],
      digest: ref.digest,
    })),
  };
}

export function availableApproval(status: WorkflowHostStatus): Review | undefined {
  if (!('approval' in status) || !status.approval?.id) return undefined;
  const { id, diagnosis, value } = status.approval;
  if (diagnosis) return { approval: id, diagnosis: diagnosis.digest };
  if (value && typeof value === 'object' && 'kind' in value && value.kind === 'workflow_review')
    return { approval: id, request: publicReview(value) };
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
    (preview.guidance !== undefined &&
      (!Array.isArray(preview.guidance) ||
        !preview.guidance.every(item => typeof item === 'string'))) ||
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
      ...(preview.trajectory === 'development' && { trajectory: 'development' as const }),
      ...(preview.browserLogin === true && { browserLogin: true as const }),
      ...(typeof preview.loginProfile === 'string' && { loginProfile: preview.loginProfile }),
      ...(preview.archiveSession === true && { archiveSession: true as const }),
      prompt: preview.prompt,
      ...(preview.skills ? { skills: preview.skills as string[] } : {}),
      inputs: preview.inputs as string[],
      memories: preview.memories as string[],
      ...(preview.guidance ? { guidance: preview.guidance as string[] } : {}),
    },
  };
}

// A preset describes ports and grants only. Local file references are opaque
// during listing and are resolved to real bytes only by the admission path.
class PresetAssets extends TemplateAssets {
  override input(value: unknown, field: string) {
    const { path } = templateInput(value, field);
    return path === undefined ? super.input(value, field) : digest(['preset-file', field, path]);
  }
}

function presetMetadata(source: string, workflows?: WorkflowRegistry) {
  const { raw, kind, maxIterations, template } = parseWorkflowTemplate(source, workflows);
  const input = templateInput(raw.input, 'input');
  if ('id' in template) {
    const releases = new Set<string>();
    const assets = new PresetAssets({ registerRelease: role => releases.add(role) });
    const steps = template.build(raw, assets);
    const roles = Object.entries(steps.nodes)
      .filter(([, node]) => node.runner.id !== evaluationRunner.id)
      .map(([role, node]) => ({
        runner: node.runner.id,
        executable: node.config.executable,
        memory: node.config.memory,
        release: releases.has(role) ? true : undefined,
      }));
    const bindings = runBindings({ steps, maxIterations });
    return {
      workflow: steps.id,
      limit: maxIterations,
      input,
      roles,
      bindings: { ...bindings, source: 'preset' as const },
    };
  }
  return {
    workflow: kind,
    bindings: presetBindings(kind, raw, maxIterations),
    limit: maxIterations,
    input,
    roles: template.generators.map(name => object(raw[name], name)),
  };
}

/** Read only metadata from the owner template. Listing must not open Memory, resolve releases or read inputs. */
export function describePreset(
  name: string,
  profile: Profile,
  workflows?: WorkflowRegistry,
): Preset {
  const { title, description } = profile;
  try {
    const { source, revision } = profileFiles(profile);
    const { workflow, bindings, limit, input, roles } = presetMetadata(source, workflows);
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
      bindings,
      limit,
      input: input.path ? 'file' : 'embedded',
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

export { summarize } from '../analysis/catalog.js';

function publishedOutputs({ summary, status }: ViewedRun) {
  const deliver =
    summary.phase === 'verified' ||
    summary.phase === 'budget_exhausted' ||
    summary.phase === 'target_met';
  return deliver
    ? workflowOutputs(status).map(({ kind, ref, name }) => ({
        kind,
        digest: ref.digest,
        ...(name && { name }),
      }))
    : [];
}

function comparisonSeries(run: ViewedRun) {
  const history = run.inspection.history;
  if (!history || history.partial) return;
  if (run.inspection.trend) return run.inspection.trend;
  const outputs = history.rounds?.length ? publishedOutputs(run) : [];
  return historyTrend(run.summary, history, outputs);
}

export function detail(run: ViewedRun, grants: Grants): RunDetail {
  const { summary, status, inspection } = run;
  const { releases, executions } = status;
  const outputs = publishedOutputs(run);
  const trend = inspection.trend ?? historyTrend(summary, inspection.history, outputs);
  const memory = experience(status);
  const review =
    grants.decide && summary.phase === 'waiting_approval' ? availableApproval(status) : undefined;
  return {
    ...summary,
    ...(status.guidance
      ? {
          guidance: {
            ...status.guidance,
            ...(finalGeneration(summary, status.guidance.roles) && { finalCall: true }),
            messages: status.guidance.messages.map(({ text, ...item }) =>
              grants.guidance ? { text, ...item } : item,
            ),
          },
        }
      : {}),
    outputs,
    executions,
    canCancel:
      grants.cancel &&
      ['pending', 'waiting_approval', 'cancel_requested', 'cancel_needs_recovery'].includes(
        status.status,
      ),
    canResume:
      grants.resume &&
      summary.phase === 'interrupted' &&
      Boolean(inspection.decisionRecorded || inspection.pending || inspection.next),
    ...(review ? { review } : {}),
    ...(memory ? { memory } : {}),
    ...(releases ? { releases } : {}),
    ...(inspection.history ? { history: inspection.history } : {}),
    ...(inspection.flow && { flow: inspection.flow }),
    ...(trend && { trend }),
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
  const comparable =
    same.source &&
    left.status.task?.reproducible !== false &&
    right.status.task?.reproducible !== false &&
    same.evaluator &&
    first.workflow === second.workflow &&
    outcome(first) === 'delivered' &&
    outcome(second) === 'delivered';
  const sameObjective =
    comparable &&
    first.objective &&
    first.objective.metric === second.objective?.metric &&
    first.objective.direction === second.objective.direction &&
    metricUnit(first) === metricUnit(second);
  const delta =
    sameObjective && first.score !== undefined && second.score !== undefined
      ? second.score - first.score
      : undefined;
  // Runs without an objective can still share measured durations. They
  // never contribute a score delta.
  const overlay = sameObjective || (comparable && !first.objective && !second.objective);
  const observations = overlay
    ? matchedObservations(
        { metric: left.inspection.metric, trend: comparisonSeries(left) },
        { metric: right.inspection.metric, trend: comparisonSeries(right) },
      )
    : {};
  return {
    left: first,
    right: second,
    ...observations,
    same,
    ...(!observations.unmatched && delta !== undefined && Number.isFinite(delta) ? { delta } : {}),
  };
}
