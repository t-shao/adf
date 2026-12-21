import { computeCanonicalDigest as digest } from '@adf/kernel';
import type { StateSnapshot } from '@langchain/langgraph';
import type { Descriptor } from './workflow-host.js';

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
): Promise<History> {
  let child = head;
  const events: StepEvidence[] = [];
  let partial = false;
  try {
    for await (const parent of history) {
      const wanted = child.parentConfig?.configurable?.checkpoint_id;
      if (!wanted) break;
      if (parent.config.configurable?.checkpoint_id !== wanted) continue;
      const stage = next(parent);
      if (stage) events.push(finished(parent, child, stage, metric));
      else if (parent.next[0] !== '__start__') partial = true;
      child = parent;
    }
  } catch {
    partial = true;
  }
  return { events: events.reverse(), partial: partial || Boolean(child.parentConfig) };
}

export async function inspectGraph(
  workflow: Descriptor,
  snapshot: StateSnapshot,
  history?: AsyncIterable<StateSnapshot>,
) {
  const { steps, maxIterations } = workflow;
  const objective =
    steps.kind === 'compiler-opt'
      ? {
          metric: steps.evalSpec.manifest.metric,
          direction: steps.evalSpec.manifest.direction,
          ...(steps.threshold === undefined ? {} : { target: steps.threshold }),
        }
      : undefined;
  return {
    source: workflow.source.digest,
    evaluator: steps.kind === 'compiler-opt' ? steps.evalSpec.digest : digest(steps.nodes.verify),
    definition: digest(workflow),
    limit: maxIterations,
    iteration: iteration(snapshot),
    at: snapshot.createdAt,
    next: next(snapshot),
    error: snapshot.tasks.some(task => Boolean(task.error)),
    objective,
    history: history ? await inspectHistory(snapshot, history, objective?.metric) : undefined,
  };
}
