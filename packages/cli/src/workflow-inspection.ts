import { computeCanonicalDigest as digest } from '@adf/kernel';
import {
  admittedAgent,
  type ReceiptStore,
  type RoundEvidence,
  type RoundReader,
  type RoundSource,
} from '@adf/runtime/host';
import type { StateSnapshot } from '@langchain/langgraph';
import { hasPendingWrites, visitAncestry } from './analysis/checkpoint-history.js';
import { type RatioMetric, ratioMetric } from './analysis/paired.js';
import { recordedTrend } from './analysis/recording.js';
import { type History, type Stage, type StepEvidence, stages } from './analysis/run.js';
import {
  type Compiled,
  elapsedBetween,
  type WorkflowMap,
  WorkflowTrace,
} from './analysis/workflow-map.js';
import type { ForkPoint } from './exploration.js';
import { runBindings } from './templates/inspection.js';
import { branchLabels } from './templates/presentation.js';
import { roundInspector, templateBindings } from './templates/registry.js';
import type { Descriptor, Fingerprints } from './workflow-definition.js';
import type { WorkflowManifest } from './workflow-directory.js';
import type { RegisteredWorkflow } from './workflows/registration.js';

export function publishedRound(history: History | undefined, sha: string) {
  return (
    history?.rounds?.some(round =>
      [round.candidate, round.baseline, round.report, round.attachment].includes(sha),
    ) ?? false
  );
}

function next(snapshot: StateSnapshot) {
  return stages.find(stage => snapshot.next.length === 1 && snapshot.next[0] === stage);
}

function iteration(snapshot: StateSnapshot): number {
  const value: unknown = snapshot.values.iteration;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** A checkpoint describes the next operation. Only its child proves what it returned. */
function finished(parent: StateSnapshot, child: StateSnapshot, stage: Stage, metric?: string) {
  const event: StepEvidence = { stage, result: 'completed' };
  if (child.createdAt) event.at = child.createdAt;
  const interval = elapsedBetween(parent, child);
  if (interval !== undefined) event.intervalMs = interval;
  if (stage === 'generate' || stage === 'fix') event.round = iteration(parent) + 1;
  if (stage === 'evaluate' || stage === 'select' || stage === 'verify')
    event.round = iteration(parent);
  if (parent.tasks.some(task => task.interrupts.length > 0)) event.reviewed = true;
  const { outcome, endReason, evaluation, incumbent } = child.values;
  if (outcome === 'rejected' || endReason === 'rejected') event.result = 'declined';
  else if (outcome === 'aborted') event.result = 'aborted';
  else if (stage === 'review') event.result = 'approved';
  else if (stage === 'verify') event.result = outcome === 'verified' ? 'passed' : 'failed';
  else if (stage === 'evaluate') {
    const value: unknown = metric && evaluation?.metrics?.[metric];
    if (evaluation?.hardPassed !== true) event.result = 'failed';
    else if (typeof value !== 'number' || !Number.isFinite(value)) event.result = 'invalid';
    else {
      event.result = 'passed';
      event.score = value;
    }
  }
  if (stage === 'select' && Number.isFinite(incumbent?.score)) event.best = incumbent.score;
  return event;
}

/** Follow only the observed head's ancestry, never another branch or an execution receipt's order. */
export async function inspectHistory(
  head: StateSnapshot,
  history: AsyncIterable<StateSnapshot>,
  metric?: string,
  verify?: (child: StateSnapshot) => Promise<RoundEvidence>,
  trace?: WorkflowTrace,
): Promise<History> {
  const completed: StateSnapshot[] = [];
  const events: StepEvidence[] = [];
  let partial = false;
  const complete = await visitAncestry(head, history, (parent, child) => {
    const stage = next(parent);
    if (verify && (stage === 'select' || stage === 'verify')) completed.push(child);
    const event = stage && finished(parent, child, stage, metric);
    const observation =
      event?.score !== undefined
        ? `本轮成绩 ${event.score}`
        : event?.best !== undefined
          ? `当前最佳 ${event.best}`
          : undefined;
    trace?.record(parent, child, event?.round, event?.result, observation);
    if (event) events.push(event);
    else if (parent.next[0] !== '__start__') partial = true;
    return true;
  });
  const rounds: RoundEvidence[] = [];
  if (verify) {
    try {
      for (const snapshot of completed.reverse()) rounds.push(await verify(snapshot));
    } catch {
      // Never promote an inconsistent checkpoint into a downloadable result.
      partial = true;
    }
  }
  return {
    events: events.reverse(),
    partial: partial || !complete,
    ...(verify ? { rounds } : {}),
  };
}

/** Custom graphs can reuse a built-in stage name, fan out or join. Do not infer
 * a built-in verdict, report or role from any of those transitions. */
async function registeredHistory(
  head: StateSnapshot,
  history: AsyncIterable<StateSnapshot>,
  trace?: WorkflowTrace,
): Promise<History> {
  const complete = await visitAncestry(head, history, (parent, child) => {
    trace?.record(parent, child, iteration(child) || undefined);
    return true;
  });
  return { events: [], partial: !complete };
}

interface Capture {
  readonly round: number;
  readonly state: boolean;
  record(selection: Pick<ForkPoint, 'round' | 'checkpoint' | 'seed'>): void;
}

function registeredTrend(
  flow: WorkflowMap,
  snapshot: StateSnapshot,
  definition: RegisteredWorkflow,
) {
  try {
    const series = definition.trend?.(snapshot.values);
    return series && recordedTrend(series, flow);
  } catch {
    // Optional presentation must never block an approval or recovery.
    return undefined;
  }
}

async function inspectGraph(
  workflow: Descriptor,
  snapshot: StateSnapshot,
  history?: AsyncIterable<StateSnapshot>,
  proof?: { reader: RoundReader; runId: string; includeSource: boolean; capture?: Capture },
  compiled?: Compiled,
  registration?: RegisteredWorkflow,
) {
  const { steps, maxIterations } = workflow;
  const sources = new Map<number, RoundSource>();
  const inspector =
    proof &&
    steps.kind !== 'registered' &&
    roundInspector({ ...workflow, steps }, proof.reader, proof.runId);
  const verify =
    proof && inspector
      ? async (checkpoint: StateSnapshot) => {
          const { runId, includeSource } = proof;
          const { source, ...round } = await inspector.verify(checkpoint.values);
          if (source) sources.set(round.round, source);
          if (!includeSource) delete round.baseline;
          if (proof.capture?.round === round.round) {
            const id = checkpoint.config.configurable?.checkpoint_id;
            if (typeof id !== 'string' || !id) throw new Error('Unidentified historical selection');
            const seed = proof.capture.state
              ? await inspector.seed?.(checkpoint.values)
              : undefined;
            proof.capture.record({
              round,
              checkpoint: digest([runId, id]),
              ...(seed ? { seed } : {}),
            });
          }
          return round;
        }
      : undefined;
  const { objective, evaluator } = templateBindings(steps);
  const trace =
    history && compiled
      ? await WorkflowTrace.open(
          compiled,
          registration ? registration.publicRoutes : Object.keys(branchLabels),
          registration?.nodeLabels,
        )
      : undefined;
  // A repeated interrupt can have persisted resume writes and no snapshot.next.
  // Project only still-interrupted tasks. Do not infer completion from that empty list.
  const interrupted =
    registration && !snapshot.next.length
      ? snapshot.tasks
          .filter(task => task.interrupts.length && task.result === undefined)
          .map(task => task.name)
      : [];
  const frontier = interrupted.length ? { ...snapshot, next: interrupted } : snapshot;
  const timeline =
    history &&
    (registration
      ? await registeredHistory(frontier, history, trace)
      : await inspectHistory(snapshot, history, objective?.metric, verify, trace));
  const flow = trace &&
    timeline && { ...trace.finish(frontier, timeline.partial), bindings: runBindings(workflow) };
  const trend = flow && registration && registeredTrend(flow, snapshot, registration);
  const current = registration && frontier.next[0];
  const activity =
    current && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,95}$/u.test(current)
      ? frontier.next.length > 1
        ? `并行任务 × ${frontier.next.length}`
        : registration?.nodeLabels && Object.hasOwn(registration.nodeLabels, current)
          ? registration.nodeLabels[current]
          : current
      : undefined;
  return {
    source: workflow.source.digest,
    evaluator,
    definition: digest(workflow),
    limit: maxIterations,
    iteration: iteration(snapshot),
    at: snapshot.createdAt,
    next: registration ? undefined : next(snapshot),
    ...(registration && {
      pending:
        frontier.next.length > 0 ||
        hasPendingWrites(snapshot) ||
        !snapshot.config.configurable?.checkpoint_id,
    }),
    ...(activity && { activity }),
    error: snapshot.tasks.some(task => Boolean(task.error)),
    objective,
    ...(proof && { sources }),
    history: timeline,
    ...(flow && { flow }),
    ...(trend && { trend }),
  };
}

export interface InspectionOptions {
  history: boolean;
  analysis?: boolean;
  fingerprints: Fingerprints;
  capture?: { round: number; state: boolean; record: (point: ForkPoint) => void };
}

function taskDetails(manifest: WorkflowManifest, receipts: ReceiptStore) {
  const { task, runId, policyDigest, runners, memory } = manifest;
  if (!task) return;
  const launches = { processes: 0, agents: 0 };
  for (const row of receipts.launches(runId)) {
    launches.processes += row.count;
    if (admittedAgent(row)) launches.agents += row.count;
  }
  const conditions = task.conditions
    ? digest([task.inputDigest, task.conditions, policyDigest, runners, memory?.snapshots ?? null])
    : undefined;
  return {
    source: task.inputDigest,
    definition: task.revision,
    launches,
    ...(conditions && task.conditions
      ? {
          conditions,
          factors: {
            input: task.inputDigest,
            setup: task.conditions,
            policy: policyDigest,
            runners: digest(runners),
            memory: memory ? digest(memory.snapshots) : null,
          },
        }
      : {}),
  };
}

function privateMetric(metric: RatioMetric) {
  try {
    return ratioMetric(metric);
  } catch {
    // Keep delivery readable, but never silently drop invalid samples and compare the rest.
    return null;
  }
}

export async function inspectRun(
  manifest: WorkflowManifest,
  receipts: ReceiptStore,
  reader: RoundReader,
  snapshot: StateSnapshot,
  history: () => AsyncIterable<StateSnapshot>,
  decisionRecorded: boolean,
  options: InspectionOptions & {
    expose: boolean;
    compiled?: Compiled;
    registration?: RegisteredWorkflow;
    metric?: RatioMetric;
  },
  memoryOwner?: { project: string; directory: string },
) {
  const { workflow, task, memory, runId } = manifest;
  const { capture } = options;
  const proof =
    options.history && task && (options.expose || options.analysis)
      ? {
          reader,
          runId,
          includeSource: !task.inputs.some(input => input.entry && input.mode === 'reference'),
          ...(capture
            ? {
                capture: {
                  ...capture,
                  record: (point: Parameters<Capture['record']>[0]) =>
                    capture.record({ ...point, workflow, task, ...(memory ? { memory } : {}) }),
                },
              }
            : {}),
        }
      : undefined;
  const graph = await inspectGraph(
    workflow,
    snapshot,
    options.history ? history() : undefined,
    proof,
    options.compiled,
    options.registration,
  );
  return {
    ...graph,
    ...taskDetails(manifest, receipts),
    ...(options.metric !== undefined && { metric: privateMetric(options.metric) }),
    ...(memory &&
      memoryOwner && { memoryDomain: digest([memoryOwner.project, memoryOwner.directory]) }),
    ...(decisionRecorded ? { decisionRecorded: true } : {}),
  };
}
