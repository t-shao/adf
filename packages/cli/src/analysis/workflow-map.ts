import type { StepMetadata } from '@adf/runtime/host';
import type { StateSnapshot } from '@langchain/langgraph';
import { hasPendingWrites } from './checkpoint-history.js';
import type { StepEvidence } from './run.js';
import type { WorkflowBindings } from './workflow-bindings.js';

// Only copy the shape of the graph. Never serialize a runnable, checkpoint ID,
// interrupt value, task payload or arbitrary LangGraph metadata.
export interface Drawable {
  nodes: Record<string, unknown>;
  edges: readonly {
    source: string;
    target: string;
    conditional?: boolean | undefined;
    data?: unknown;
  }[];
}

export interface Compiled {
  getGraphAsync(): Promise<Drawable>;
}

export interface WorkflowEdge {
  source: string;
  target: string;
  conditional: boolean;
  route?: string;
}

export interface WorkflowDefinition {
  nodes: string[];
  edges: WorkflowEdge[];
  annotations?: Record<string, StepMetadata>;
  nodeLabels?: Record<string, string>;
}

export interface FlowStep {
  nodes: string[];
  round?: number;
  intervalMs?: number;
  result?: StepEvidence['result'];
  reviewed?: boolean;
  observation?: string;
}

export interface WorkflowMap extends WorkflowDefinition {
  bindings?: WorkflowBindings;
  steps: FlowStep[];
  next: string[];
  partial: boolean;
  paused?: boolean;
  failed?: boolean;
}

function publicIdentifier(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name);
}

function channels(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 64 && value.every(publicIdentifier);
}

// LangGraph metadata also carries tracing and application context. Keep only
// the typed display fields under adfStep, never pass the metadata through.
function annotation(node: unknown): StepMetadata | undefined {
  if (!node || typeof node !== 'object' || !('metadata' in node)) return;
  const { metadata } = node;
  if (!metadata || typeof metadata !== 'object' || !('adfStep' in metadata)) return;
  const entry = metadata.adfStep;
  if (
    !entry ||
    typeof entry !== 'object' ||
    !('kind' in entry) ||
    !('reads' in entry) ||
    !('writes' in entry)
  )
    return;
  const { kind, reads, writes } = entry;
  if (!channels(reads) || !channels(writes)) return;
  if (kind === 'worker' && 'role' in entry && publicIdentifier(entry.role))
    return { kind, role: entry.role, reads: [...reads], writes: [...writes] };
  if (kind === 'state' || kind === 'parallel' || kind === 'interrupt' || kind === 'disabled')
    return { kind, reads: [...reads], writes: [...writes] };
}

export function topology(
  graph: Drawable,
  publicRoutes: readonly string[] = [],
  labels?: Readonly<Record<string, string>>,
): WorkflowDefinition {
  const nodes = Object.keys(graph.nodes);
  if (!nodes.length || nodes.some(name => !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,95}$/u.test(name)))
    throw new Error('Expected public node identifiers');
  const names = new Set(nodes);
  const edges = graph.edges.map(({ source, target, conditional, data }) => {
    if (!names.has(source) || !names.has(target)) throw new Error('Unknown graph endpoint');
    const known = conditional && publicIdentifier(data) && publicRoutes.includes(data);
    return { source, target, conditional: Boolean(conditional), ...(known && { route: data }) };
  });
  const nodeLabels: Record<string, string> = Object.create(null);
  if (labels) {
    for (const name of nodes) {
      if (!Object.hasOwn(labels, name) || name === '__start__' || name === '__end__') continue;
      const label = labels[name];
      if (typeof label !== 'string' || !label.trim() || label.length > 64)
        throw new Error('Invalid public node label');
      nodeLabels[name] = label;
    }
  }
  const annotations: Record<string, StepMetadata> = Object.create(null);
  for (const id of nodes) {
    const step = annotation(graph.nodes[id]);
    if (step) annotations[id] = step;
  }
  return {
    nodes,
    edges,
    ...(Object.keys(annotations).length > 0 && { annotations }),
    ...(Object.keys(nodeLabels).length > 0 && { nodeLabels }),
  };
}

export function elapsedBetween(parent: StateSnapshot, child: StateSnapshot) {
  if (!parent.createdAt || !child.createdAt) return;
  const ms = Date.parse(child.createdAt) - Date.parse(parent.createdAt);
  return ms >= 0 ? ms : undefined;
}

/** Collect during the existing inspection pass. One LangGraph superstep can
 * include several parallel Send tasks, possibly with the same name. */
export class WorkflowTrace {
  private readonly steps: FlowStep[] = [];
  private readonly names: Set<string>;
  private truncated = false;

  private constructor(private readonly graph: WorkflowDefinition) {
    this.names = new Set(graph.nodes);
  }

  static async open(
    compiled: Compiled,
    publicRoutes: readonly string[] = [],
    nodeLabels?: Readonly<Record<string, string>>,
  ) {
    try {
      return new WorkflowTrace(topology(await compiled.getGraphAsync(), publicRoutes, nodeLabels));
    } catch {
      // Drawing is optional and must never block a report or approval.
      return undefined;
    }
  }

  record(
    parent: StateSnapshot,
    child: StateSnapshot,
    round?: number,
    result?: StepEvidence['result'],
    observation?: string,
  ) {
    if (this.truncated) return;
    if (!parent.next.length || !parent.next.every(name => this.names.has(name))) {
      this.truncated = true;
      return;
    }
    const intervalMs = elapsedBetween(parent, child);
    this.steps.push({
      nodes: [...parent.next],
      ...(round !== undefined && { round }),
      ...(intervalMs !== undefined && { intervalMs }),
      ...(result && { result }),
      ...(observation && { observation }),
      ...(parent.tasks.some(task => task.interrupts.length) && { reviewed: true }),
    });
  }

  finish(head: StateSnapshot, partial: boolean): WorkflowMap {
    const next = head.next.filter(name => this.names.has(name));
    return {
      ...this.graph,
      steps: this.steps.toReversed(),
      next,
      partial:
        partial || this.truncated || hasPendingWrites(head) || next.length !== head.next.length,
      ...(head.tasks.some(task => task.interrupts.length) && { paused: true }),
      ...(head.tasks.some(task => Boolean(task.error)) && { failed: true }),
    };
  }
}
