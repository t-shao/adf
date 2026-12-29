import { computeCanonicalDigest as digest } from '@adf/kernel';
import {
  admittedAgent,
  type ReceiptStore,
  type RoundEvidence,
  type RoundSource,
} from '@adf/runtime/host';
import type { StateSnapshot } from '@langchain/langgraph';
import { hasPendingWrites, visitAncestry } from './analysis/checkpoint-history.js';
import { type RatioMetric, ratioMetric } from './analysis/paired.js';
import { recordedTrend } from './analysis/recording.js';
import type { History } from './analysis/run.js';
import { type Compiled, type WorkflowMap, WorkflowTrace } from './analysis/workflow-map.js';
import type { ForkPoint } from './exploration.js';
import { runBindings } from './templates/inspection.js';
import { templateBindings } from './templates/registry.js';
import type { Descriptor, Fingerprints } from './workflow-definition.js';
import type { WorkflowManifest } from './workflow-directory.js';
import type { RegisteredWorkflow } from './workflows/registration.js';

export function publishedRound(history: History | undefined, sha: string) {
  return (
    (!history?.partial &&
      history?.rounds?.some(round =>
        [round.candidate, round.baseline, round.report, round.attachment].includes(sha),
      )) ??
    false
  );
}

function iteration(snapshot: StateSnapshot): number {
  const value: unknown = snapshot.values.iteration;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

type RoundVerifier = (values: Readonly<Record<string, unknown>>) => RoundEvidence | undefined;

async function registeredHistory(
  head: StateSnapshot,
  history: AsyncIterable<StateSnapshot>,
  trace: WorkflowTrace | undefined,
  proof:
    | { round: RoundVerifier; runId: string; includeSource: boolean; capture?: Capture }
    | undefined,
  sources: Map<number, RoundSource>,
  limit: number,
): Promise<History> {
  const checkpoints: StateSnapshot[] = [];
  const complete = await visitAncestry(head, history, (parent, child) => {
    trace?.record(parent, child, iteration(child) || undefined);
    if (proof) checkpoints.push(child);
    return true;
  });
  if (!proof) return { events: [], partial: !complete };
  const rounds: RoundEvidence[] = [];
  try {
    for (const checkpoint of checkpoints.reverse()) {
      const selection = proof.round(checkpoint.values);
      if (!selection) continue;
      const { source, ...round } = selection;
      if (round.round !== rounds.length + 1 || round.round > limit)
        throw new Error('Invalid historical sequence');
      if (source) sources.set(round.round, source);
      if (!proof.includeSource) delete round.baseline;
      if (proof.capture?.round === round.round) {
        const id = checkpoint.config.configurable?.checkpoint_id;
        if (typeof id !== 'string' || !id) throw new Error('Unidentified historical selection');
        proof.capture.record({ round, checkpoint: digest([proof.runId, id]) });
      }
      rounds.push(round);
    }
  } catch {
    return { events: [], partial: true, rounds: [] };
  }
  return { events: [], partial: !complete, rounds };
}

interface Capture {
  readonly round: number;
  record(selection: Pick<ForkPoint, 'round' | 'checkpoint'>): void;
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
  proof?: { round: RoundVerifier; runId: string; includeSource: boolean; capture?: Capture },
  compiled?: Compiled,
  registration?: RegisteredWorkflow,
) {
  const { steps, maxIterations } = workflow;
  const sources = new Map<number, RoundSource>();
  const { objective, evaluator } = templateBindings(steps);
  const trace =
    history && compiled
      ? await WorkflowTrace.open(compiled, registration?.publicRoutes, registration?.nodeLabels)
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
    history && (await registeredHistory(frontier, history, trace, proof, sources, maxIterations));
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
  capture?: { round: number; record: (point: ForkPoint) => void };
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
  snapshot: StateSnapshot,
  history: () => AsyncIterable<StateSnapshot>,
  decisionRecorded: boolean,
  options: InspectionOptions & {
    expose: boolean;
    strategy?: RoundEvidence['strategy'];
    compiled?: Compiled;
    registration?: RegisteredWorkflow;
    round?: RoundVerifier;
    metric?: RatioMetric;
  },
  memoryOwner?: { project: string; directory: string },
) {
  const { workflow, task, memory, runId } = manifest;
  const { capture } = options;
  const proof =
    options.history && task && options.round && (options.expose || options.analysis)
      ? {
          round: options.round,
          runId,
          includeSource: !task.inputs.some(input => input.entry && input.mode === 'reference'),
          ...(capture
            ? {
                capture: {
                  ...capture,
                  record: (point: Parameters<Capture['record']>[0]) =>
                    capture.record({ ...point, workflow, task }),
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
    ...(options.expose && options.strategy && { strategy: options.strategy }),
    ...(options.metric !== undefined && { metric: privateMetric(options.metric) }),
    ...(memory &&
      memoryOwner && { memoryDomain: digest([memoryOwner.project, memoryOwner.directory]) }),
    ...(decisionRecorded ? { decisionRecorded: true } : {}),
  };
}
