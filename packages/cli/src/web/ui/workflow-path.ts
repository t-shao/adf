import type { WorkflowDefinition, WorkflowEdge, WorkflowMap } from '../../analysis/workflow-map.js';
import { observedTargets } from './workflow-node.js';

export function edgeKey(source: string, target: string) {
  return `${source}/${target}`;
}

/** A parallel dispatch has multiple tasks but only one graph transition.
 * Intersect the trace with the native edges when drawing. */
export function visits(flow: WorkflowMap, length: number) {
  const nodes = new Map<string, number>();
  const edges = new Map<string, number>();
  const parallel = new Map<string, number>();
  let previous: string[] = [];
  for (const step of flow.steps.slice(0, length)) {
    const current = new Map<string, number>();
    for (const id of step.nodes) current.set(id, (current.get(id) ?? 0) + 1);
    for (const [id, tasks] of current) {
      nodes.set(id, (nodes.get(id) ?? 0) + tasks);
      if (tasks > 1) parallel.set(id, tasks);
    }
    for (const source of new Set(previous)) {
      for (const target of observedTargets(flow, previous, step.nodes, source)) {
        const name = edgeKey(source, target);
        edges.set(name, (edges.get(name) ?? 0) + 1);
      }
    }
    previous = step.nodes;
  }
  if (
    !flow.partial &&
    !flow.failed &&
    !flow.paused &&
    length === flow.steps.length &&
    !flow.next.length
  ) {
    for (const source of new Set(previous)) {
      if (!observedTargets(flow, previous, ['__end__'], source).length) continue;
      nodes.set('__end__', 1);
      edges.set(edgeKey(source, '__end__'), 1);
    }
  }
  return { nodes, edges, parallel };
}

// Only fold alternatives where both ends already have a visible path.
// A fork into otherwise isolated nodes must keep both branches.
export function previewBranches(definition: WorkflowDefinition) {
  const enabled = definition.nodes.filter(id => definition.annotations?.[id]?.kind !== 'disabled');
  const adjacent = new Map(enabled.map((id, index) => [id, enabled[index + 1]]));
  const forward = new Map<string, string>();
  const connected = new Set<string>(['__end__']);
  for (const { source, target } of definition.edges) {
    if (adjacent.get(source) === target && target !== '__end__') {
      forward.set(source, target);
      connected.add(target);
    }
  }
  return (edge: WorkflowEdge, focus: string) => {
    if (edge.source === focus || !edge.conditional || !connected.has(edge.target)) return true;
    const next = forward.get(edge.source);
    return !next || next === edge.target;
  };
}

// Export the same public graph displayed here. LangChain's raw Mermaid also
// serializes private node metadata and unreviewed conditional edge payloads.
export function mermaid(definition: WorkflowDefinition) {
  const ids = new Map(definition.nodes.map((name, index) => [name, `n${index}`]));
  const lines = ['flowchart TD'];
  for (const [name, id] of ids) lines.push(`  ${id}["${name}"]`);
  for (const { source, target, conditional, route } of definition.edges) {
    const arrow = conditional ? '-.->' : '-->';
    const label = route ? `|${route}|` : '';
    lines.push(`  ${ids.get(source)} ${arrow}${label} ${ids.get(target)}`);
  }
  return lines.join('\n');
}

/** Prefer a real decision point over assuming a particular node name. */
export function previewFocus(definition: WorkflowDefinition) {
  const counts = new Map<string, number>();
  for (const { source, conditional } of definition.edges) {
    if (conditional) counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  const business = definition.nodes.filter(
    id =>
      id !== '__start__' && id !== '__end__' && definition.annotations?.[id]?.kind !== 'disabled',
  );
  return (
    business.find(id => definition.annotations?.[id]?.kind === 'interrupt') ??
    // Prefer the most informative decision when several routes branch.
    business
      .filter(id => (counts.get(id) ?? 0) > 1)
      .sort((left, right) => counts.get(right)! - counts.get(left)!)[0] ??
    business[0] ??
    definition.nodes[0]
  );
}

/** An earlier iteration cannot supply a result for the new pending visit. */
export function pendingAt(flow: WorkflowMap, id: string, cursor: number) {
  return cursor === flow.steps.length && flow.next.includes(id);
}

export function latestIndex(flow: WorkflowMap, id: string, cursor: number, replay = false) {
  // A loop can schedule the same node immediately after a completed visit.
  if (pendingAt(flow, id, cursor) && !replay) return -1;
  return flow.steps.findLastIndex((step, index) => index < cursor && step.nodes.includes(id));
}

export function recentDestination(flow: WorkflowMap, id: string, cursor: number): string[] {
  const latest = latestIndex(flow, id, cursor);
  if (latest < 0) return [];
  const current = flow.steps[latest]!;
  const next = flow.steps[latest + 1]?.nodes ?? flow.next;
  const complete = !flow.partial && !flow.paused && !flow.failed;
  return observedTargets(flow, current.nodes, next.length || !complete ? next : ['__end__'], id);
}
