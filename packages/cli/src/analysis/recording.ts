import type { TrendSeries } from './trend.js';
import { type Drawable, type FlowStep, topology, type WorkflowMap } from './workflow-map.js';

/** Host-authorized snapshot. The historical graph need not match the current preview. */
export interface RecordedPath {
  graph: Drawable;
  publicRoutes?: readonly string[];
  nodeLabels?: Readonly<Record<string, string>>;
  steps: readonly FlowStep[];
  next: readonly string[];
  partial: boolean;
  paused?: boolean;
  failed?: boolean;
}

export function publicText(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected public history text');
  return value;
}

function roundNumber(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid history round');
  return value;
}

function optionalFlag(value: unknown, name: string) {
  if (value !== undefined && typeof value !== 'boolean')
    throw new Error(`Expected a boolean history flag: ${name}`);
  return value === true;
}

// Project fields explicitly. Never retain an execution object or spread provider metadata.
export function recordedPath(path: RecordedPath): WorkflowMap {
  for (const edge of path.graph.edges) optionalFlag(edge.conditional, 'conditional');
  const definition = topology(path.graph, path.publicRoutes, path.nodeLabels);
  const names = new Set(definition.nodes);
  function nodes(list: readonly string[]) {
    if (!Array.isArray(list) || list.some(name => !names.has(name)))
      throw new Error('History references an unknown node');
    return [...list];
  }
  const next = nodes(path.next);
  const paused = optionalFlag(path.paused, 'paused');
  const failed = optionalFlag(path.failed, 'failed');
  if (typeof path.partial !== 'boolean' || (!path.partial && paused && !next.length))
    throw new Error('Incomplete history frontier');
  const steps = path.steps.map(step => {
    const { round, intervalMs, observation, result } = step;
    if (
      result !== undefined &&
      !['completed', 'declined', 'aborted', 'failed', 'passed', 'approved', 'invalid'].includes(
        result,
      )
    )
      throw new Error('Invalid history step result');
    const scheduled = nodes(step.nodes);
    if (
      !scheduled.length ||
      (intervalMs !== undefined && (!Number.isFinite(intervalMs) || intervalMs < 0))
    )
      throw new Error('Invalid history step');
    return {
      nodes: scheduled,
      ...(round !== undefined && { round: roundNumber(round) }),
      ...(intervalMs !== undefined && { intervalMs }),
      ...(observation !== undefined && { observation: publicText(observation) }),
      ...(result && { result }),
      ...(optionalFlag(step.reviewed, 'reviewed') && { reviewed: true }),
    };
  });
  return {
    ...definition,
    steps,
    next,
    partial: path.partial,
    ...(paused && { paused }),
    ...(failed && { failed }),
  };
}

export function recordedTrend(series: TrendSeries, flow: WorkflowMap): TrendSeries {
  const keys = new Set<string>();
  const metrics = series.metrics.map(({ key, label, node, unit, direction, target }) => {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(publicText(key)) ||
      keys.has(key) ||
      (node !== undefined && !flow.nodes.includes(node)) ||
      (direction !== undefined && direction !== 'minimize' && direction !== 'maximize') ||
      (target !== undefined && !Number.isFinite(target))
    )
      throw new Error('Invalid history metric');
    keys.add(key);
    return {
      key,
      label: publicText(label),
      ...(node && { node }),
      ...(unit !== undefined && { unit: publicText(unit) }),
      ...(direction && { direction }),
      ...(target !== undefined && { target }),
    };
  });
  let previous = -1;
  const points = series.points.map(({ round, metrics: readings, note, selected }) => {
    if (roundNumber(round) <= previous) throw new Error('Expected increasing history rounds');
    previous = round;
    const values: Record<string, number | null> = Object.create(null);
    for (const key of keys) {
      const value = readings && Object.hasOwn(readings, key) ? readings[key] : null;
      if (value != null && !Number.isFinite(value)) throw new Error('Invalid history reading');
      values[key] = value ?? null;
    }
    return {
      round,
      metrics: values,
      ...(optionalFlag(selected, 'selected') && { selected: true }),
      ...(note !== undefined && { note: publicText(note) }),
    };
  });
  if (!points.length || !metrics.length) throw new Error('Empty history trend');
  return { metrics, points, ...(series.note !== undefined && { note: publicText(series.note) }) };
}
