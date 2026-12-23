import { computeCanonicalDigest as digest } from '@adf/kernel';
import {
  admittedAgent,
  type ReceiptStore,
  type RoundEvidence,
  type RoundReader,
  type RoundSource,
} from '@adf/runtime/host';
import type { StateSnapshot } from '@langchain/langgraph';
import type { ForkPoint } from './exploration.js';
import { roundInspector, templateBindings } from './templates/registry.js';
import type { Descriptor, Fingerprints } from './workflow-definition.js';
import type { WorkflowManifest } from './workflow-directory.js';

const stages = [
  'reproduce',
  'diagnose',
  'review',
  'fix',
  'verify',
  'prepare',
  'generate',
  'evaluate',
  'select',
  'consume',
] as const;
export type Stage = (typeof stages)[number];

export interface StepEvidence {
  stage: Stage;
  at?: string;
  /** Wall time between adjacent checkpoints, including any wait for a decision. */
  intervalMs?: number;
  round?: number;
  result: 'completed' | 'declined' | 'aborted' | 'failed' | 'passed' | 'approved' | 'invalid';
  reviewed?: boolean;
  score?: number;
  best?: number;
}

export interface History {
  events: StepEvidence[];
  partial: boolean;
  rounds?: RoundEvidence[];
}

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
  if (child.createdAt) {
    event.at = child.createdAt;
    if (parent.createdAt) {
      const interval = Date.parse(child.createdAt) - Date.parse(parent.createdAt);
      if (interval >= 0) event.intervalMs = interval;
    }
  }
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
): Promise<History> {
  const completed: StateSnapshot[] = [];
  let child = head;
  const events: StepEvidence[] = [];
  let partial = false;
  try {
    for await (const parent of history) {
      const wanted = child.parentConfig?.configurable?.checkpoint_id;
      if (!wanted) break;
      if (parent.config.configurable?.checkpoint_id !== wanted) continue;
      const stage = next(parent);
      if (verify && (stage === 'select' || stage === 'verify')) completed.push(child);
      if (stage) events.push(finished(parent, child, stage, metric));
      else if (parent.next[0] !== '__start__') partial = true;
      child = parent;
    }
  } catch {
    partial = true;
  }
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
    partial: partial || Boolean(child.parentConfig),
    ...(verify ? { rounds } : {}),
  };
}

interface Capture {
  readonly round: number;
  readonly state: boolean;
  record(selection: Pick<ForkPoint, 'round' | 'checkpoint' | 'seed'>): void;
}

async function inspectGraph(
  workflow: Descriptor,
  snapshot: StateSnapshot,
  history?: AsyncIterable<StateSnapshot>,
  proof?: { reader: RoundReader; runId: string; includeSource: boolean; capture?: Capture },
) {
  const { steps, maxIterations } = workflow;
  const sources = new Map<number, RoundSource>();
  const inspector = proof && roundInspector(workflow, proof.reader, proof.runId);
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
  return {
    source: workflow.source.digest,
    evaluator,
    definition: digest(workflow),
    limit: maxIterations,
    iteration: iteration(snapshot),
    at: snapshot.createdAt,
    next: next(snapshot),
    error: snapshot.tasks.some(task => Boolean(task.error)),
    objective,
    ...(proof && { sources }),
    history: history
      ? await inspectHistory(snapshot, history, objective?.metric, verify)
      : undefined,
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

export async function inspectRun(
  manifest: WorkflowManifest,
  receipts: ReceiptStore,
  reader: RoundReader,
  snapshot: StateSnapshot,
  history: () => AsyncIterable<StateSnapshot>,
  decisionRecorded: boolean,
  options: InspectionOptions & { expose: boolean },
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
  );
  return {
    ...graph,
    ...taskDetails(manifest, receipts),
    ...(memory &&
      memoryOwner && { memoryDomain: digest([memoryOwner.project, memoryOwner.directory]) }),
    ...(decisionRecorded ? { decisionRecorded: true } : {}),
  };
}
