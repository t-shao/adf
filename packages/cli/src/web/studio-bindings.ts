import {
  type ArtifactRef,
  canonicalJson,
  type EdgeTarget,
  type GraphDef,
  type LoopNode,
} from '@adf/kernel';

interface PortBinding {
  readonly owners: ReadonlySet<string>;
  readonly knownRefs?: readonly ArtifactRef[];
  readonly guaranteed: boolean;
  readonly freshAttempt?: boolean;
}

export type PortBindings = Map<string, PortBinding>;
export class OutcomeMap extends Map<string, PortBindings[]> {
  constructor(
    entries?: Iterable<readonly [string, PortBindings[]]>,
    readonly overflow?: PortBindings,
    readonly exactOnly: ReadonlySet<string> = new Set(),
    readonly spilledLabels: ReadonlySet<string> = new Set(),
  ) {
    super(entries);
  }

  override get(outcome: string): PortBindings[] | undefined {
    return (
      super.get(outcome) ??
      (this.overflow && this.spilledLabels.has(outcome) ? [this.overflow] : undefined)
    );
  }
}

export type OutcomeBindings = OutcomeMap;
export const MAX_PROPAGATE_STATES = 2048;

export interface FlowResult {
  readonly exits: OutcomeBindings;
  readonly canPause: boolean;
}

export interface FlowStart {
  readonly target: EdgeTarget;
  readonly bindings: PortBindings;
}

export function unknownBinding(
  owners: ReadonlySet<string> = new Set(),
  guaranteed = false,
  freshAttempt = false,
): PortBinding {
  return { owners, guaranteed, ...(freshAttempt ? { freshAttempt: true } : {}) };
}

function mergeBinding(left: PortBinding | undefined, right: PortBinding | undefined): PortBinding {
  const owners = new Set([...(left?.owners ?? []), ...(right?.owners ?? [])]);
  const guaranteed = left?.guaranteed === true && right?.guaranteed === true;
  if (!left?.knownRefs || !right?.knownRefs) {
    return unknownBinding(
      owners,
      guaranteed,
      left?.freshAttempt === true && right?.freshAttempt === true,
    );
  }
  const references = new Map(
    [...left.knownRefs, ...right.knownRefs].map(ref => [canonicalJson(ref), ref]),
  );
  const knownRefs = [...references.keys()].sort().map(key => references.get(key)!);
  return { owners, guaranteed, knownRefs };
}

export function conditionalOverwrite(
  existing: PortBinding | undefined,
  incoming: PortBinding | undefined,
): PortBinding {
  const merged = mergeBinding(existing, incoming);
  // An absent optional replacement leaves an existing artifact in place.
  return existing?.guaranteed ? { ...merged, guaranteed: true } : merged;
}

// A join retains concrete alternatives only if no incoming path has an unknown reference.
export function mergeBindings(left: PortBindings | undefined, right: PortBindings): PortBindings {
  if (!left) return new Map(right);
  const ports = new Set([...left.keys(), ...right.keys()]);
  return new Map([...ports].map(port => [port, mergeBinding(left.get(port), right.get(port))]));
}

type KeyedBindings = Map<string, PortBindings>;

function mergeBindingStates(states: Iterable<PortBindings>, incoming?: PortBindings): PortBindings {
  let merged = incoming;
  for (const state of states) merged = mergeBindings(merged, state);
  return merged ?? new Map();
}

abstract class BoundedBindingStates {
  protected readonly states = new Map<string, KeyedBindings>();
  private admitted = 0;
  private coalesced = false;

  private addMerged(location: string, bindings: PortBindings): void {
    const existing = this.states.get(location);
    this.states.set(
      location,
      new Map([['merged', mergeBindingStates(existing?.values() ?? [], bindings)]]),
    );
  }

  protected coalesce(): void {
    if (this.coalesced) return;
    this.coalesced = true;
    for (const [location, states] of this.states) {
      this.states.set(location, new Map([['merged', mergeBindingStates(states.values())]]));
    }
  }

  add(location: string, bindings: PortBindings): void {
    if (this.coalesced) {
      this.addMerged(location, bindings);
      return;
    }
    const states = this.states.get(location) ?? new Map<string, PortBindings>();
    const key = bindingsKey(bindings);
    if (states.has(key)) return;
    if (this.admitted === MAX_PROPAGATE_STATES) {
      // Only pathological graphs lose correlation: collapse outstanding work
      // once, then keep a single conservative state for each remaining location.
      this.coalesce();
      this.addMerged(location, bindings);
      return;
    }
    states.set(key, bindings);
    this.states.set(location, states);
    this.admitted++;
  }
}

export class OutcomeStates extends BoundedBindingStates {
  private overflow?: PortBindings;
  private readonly spilledLabels = new Set<string>();

  constructor(private readonly exactOnly: ReadonlySet<string> = new Set()) {
    super();
  }

  private spillExcess(): void {
    this.coalesce();
    const excess = this.states.size - (MAX_PROPAGATE_STATES - 1);
    // Keep loop control exits distinct from normal stop outcomes: an abort
    // publishes no outputs even if every normal stop publishes the same port.
    const spilled = [...this.states.keys()]
      .reverse()
      .filter(outcome => !this.exactOnly.has(outcome))
      .slice(0, excess);
    for (const outcome of spilled) {
      this.overflow = mergeBindingStates(this.states.get(outcome)!.values(), this.overflow);
      this.spilledLabels.add(outcome);
      this.states.delete(outcome);
    }
  }

  override add(outcome: string, bindings: PortBindings): void {
    if (this.overflow && !this.states.has(outcome) && !this.exactOnly.has(outcome)) {
      this.overflow = mergeBindings(this.overflow, bindings);
      this.spilledLabels.add(outcome);
      return;
    }
    super.add(outcome, bindings);
    if (this.states.size + (this.overflow ? 1 : 0) > MAX_PROPAGATE_STATES) this.spillExcess();
  }

  result(): OutcomeBindings {
    return new OutcomeMap(
      [...this.states].map(([outcome, states]) => [outcome, [...states.values()]]),
      this.overflow,
      this.exactOnly,
      new Set(this.spilledLabels),
    );
  }
}

export class PropagationPending extends BoundedBindingStates {
  take(nodeId: string): PortBindings[] {
    const states = this.states.get(nodeId);
    this.states.delete(nodeId);
    return states ? [...states.values()] : [];
  }
}

export function* outcomeEntries(
  source: OutcomeBindings,
  declaredOutcomes: readonly string[],
): Iterable<[string, PortBindings[]]> {
  if (!source.overflow) {
    yield* source;
    return;
  }
  // Only emitted labels may use overflow, even after crossing a child graph.
  for (const outcome of new Set([...source.keys(), ...declaredOutcomes])) {
    const states = source.get(outcome);
    if (states) yield [outcome, states];
  }
}

export function mapOutcomeStates(
  source: OutcomeBindings,
  declaredOutcomes: readonly string[],
  transform: (outcome: string, bindings: PortBindings) => PortBindings,
): OutcomeBindings {
  const exits = new OutcomeStates(source.exactOnly);
  for (const [outcome, states] of outcomeEntries(source, declaredOutcomes)) {
    for (const bindings of states) exits.add(outcome, transform(outcome, bindings));
  }
  return exits.result();
}

export function applyChildOutputs(parent: PortBindings, output: PortBindings): PortBindings {
  const bindings = new Map(parent);
  for (const [port, incoming] of output) {
    bindings.set(
      port,
      incoming.guaranteed ? incoming : conditionalOverwrite(parent.get(port), incoming),
    );
  }
  return bindings;
}

export function mappedBindings(
  mapping: Readonly<Record<string, string>>,
  source: PortBindings,
): PortBindings {
  return new Map(
    Object.entries(mapping).map(([port, sourcePort]) => [
      port,
      source.get(sourcePort) ?? unknownBinding(),
    ]),
  );
}

export function selectBindings(ports: readonly string[], bindings: PortBindings): PortBindings {
  return new Map(
    ports.map(port => [port, { ...(bindings.get(port) ?? unknownBinding()), guaranteed: true }]),
  );
}

export function bindingsKey(bindings: PortBindings): string {
  return canonicalJson(
    [...bindings.keys()].sort().map(port => {
      const binding = bindings.get(port)!;
      return [
        port,
        [...binding.owners].sort(),
        binding.knownRefs ?? null,
        binding.guaranteed,
        binding.freshAttempt === true,
      ];
    }),
  );
}

export function graphOrder(graph: GraphDef): string[] {
  const visited = new Set<string>();
  const order: string[] = [];
  function visit(nodeId: string): void {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    for (const edge of graph.edges) {
      if (edge.from === nodeId && edge.to.kind === 'node') visit(edge.to.nodeId);
    }
    order.push(nodeId);
  }
  visit(graph.entryNodeId);
  return order.reverse();
}

export function initialCarry(node: LoopNode, parent: PortBindings): PortBindings {
  const carry: PortBindings = new Map();
  for (const [port, spec] of Object.entries(node.carry)) {
    if (spec.initialFromParentPort !== undefined) {
      carry.set(port, parent.get(spec.initialFromParentPort) ?? unknownBinding());
    }
  }
  return carry;
}

export function continuedCarry(
  node: LoopNode,
  outcome: string,
  output: PortBindings,
): PortBindings {
  const carry: PortBindings = new Map();
  for (const [port, spec] of Object.entries(node.carry)) {
    const mapping = spec.fromBodyOutputPort;
    const sourcePort = typeof mapping === 'string' ? mapping : mapping?.[outcome];
    if (sourcePort !== undefined && output.has(sourcePort)) {
      carry.set(port, output.get(sourcePort)!);
    }
  }
  return carry;
}

export function nodeOutputs(
  node: GraphDef['nodes'][string],
  outcome: string,
  bindings: PortBindings,
  owner: string,
): PortBindings {
  const next = new Map(bindings);
  if (node.kind === 'exec') {
    for (const port of Object.keys(node.outputs))
      next.set(port, unknownBinding(new Set([owner]), true, true));
  } else if (node.kind === 'gate' && outcome === 'pass') {
    for (const port of node.publishApprovedInputs ?? Object.keys(node.inputs)) {
      const spec = node.inputs[port]!;
      const source = bindings.get(spec.fromPort ?? port);
      if (!source) continue;
      if (source.guaranteed) {
        next.set(port, source);
      } else {
        next.set(port, conditionalOverwrite(bindings.get(port), source));
      }
    }
  } else if (node.kind === 'gate' && outcome === 'reject' && node.rejectFeedbackOutput) {
    // Feedback is optional: the existing producer may survive the rejection.
    const port = node.rejectFeedbackOutput.port;
    next.set(port, conditionalOverwrite(bindings.get(port), unknownBinding()));
  }
  return next;
}
