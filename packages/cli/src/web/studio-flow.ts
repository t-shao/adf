import {
  type ArtifactRef,
  canonicalJson,
  type EdgeTarget,
  type ExecStepNode,
  type GraphDef,
  type GraphPathStep,
  type LoopActivation,
  type LoopNode,
  type RunCheckpoint,
  type RunFactsProjection,
  type WorkflowBundle,
} from '@adf/kernel';
import {
  applyChildOutputs,
  bindingsKey,
  conditionalOverwrite,
  continuedCarry,
  type FlowResult,
  type FlowStart,
  graphOrder,
  initialCarry,
  MAX_PROPAGATE_STATES,
  mapOutcomeStates,
  mappedBindings,
  mergeBindings,
  nodeOutputs,
  OutcomeMap,
  OutcomeStates,
  type PortBindings,
  PropagationPending,
  selectBindings,
  unknownBinding,
} from './studio-bindings.js';
import {
  checkpointAttributions,
  concreteIterationExits,
  concreteReportOutput,
  emptyIncumbent,
  type Incumbent,
  iterationInputs,
  mergeIncumbents,
  publishBest,
  type ReportEvidence,
  scoreFields,
  targetOnExit,
  updateIncumbent,
} from './studio-evaluation.js';
import { type FutureLoop, type FutureNode, graphAt, locationKey } from './studio-graph.js';

function routerRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function routerScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function parameterValue(parameters: unknown, path: unknown): unknown {
  if (!Array.isArray(path)) return undefined;
  let value = parameters;
  for (const segment of path) {
    if (
      typeof segment !== 'string' ||
      value === null ||
      typeof value !== 'object' ||
      !Object.hasOwn(value, segment)
    ) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function matchRouterRule(
  rule: Record<string, unknown>,
  actual: string | number | boolean,
): boolean | undefined {
  if (rule.op === 'in') {
    if (
      !Array.isArray(rule.value) ||
      (rule.value.length > 0 && !rule.value.some(value => typeof value === typeof actual))
    ) {
      return undefined;
    }
    return rule.value.includes(actual);
  }
  if (rule.op === 'eq' || rule.op === 'neq') {
    if (typeof rule.value !== typeof actual) return undefined;
    return rule.op === 'eq' ? actual === rule.value : actual !== rule.value;
  }
  if (typeof actual !== 'number' || typeof rule.value !== 'number') return undefined;
  switch (rule.op) {
    case 'gt':
      return actual > rule.value;
    case 'gte':
      return actual >= rule.value;
    case 'lt':
      return actual < rule.value;
    case 'lte':
      return actual <= rule.value;
    default:
      return undefined;
  }
}

function routerRulesCompatible(rules: unknown, actual: unknown): boolean {
  if (!routerScalar(actual) || !Array.isArray(rules)) return false;
  for (const rule of rules) {
    if (!routerRecord(rule)) return false;
    const matched = matchRouterRule(rule, actual);
    if (matched === undefined) return false;
    if (matched) return true;
  }
  return true;
}

function routerCanFail(
  node: ExecStepNode,
  facts: RunFactsProjection,
  bindings: PortBindings,
): boolean {
  const { source, rules, onMissing } = node.config;
  if (
    routerRecord(onMissing) &&
    typeof onMissing.outcome === 'string' &&
    node.outcomes.includes(onMissing.outcome)
  ) {
    return false;
  }
  if (!routerRecord(source)) return true;
  if (source.kind === 'parameter') {
    return !routerRulesCompatible(rules, parameterValue(facts.baseline.parameters, source.path));
  }
  // CAS-backed JSON sources may fail even with a frozen artifact reference.
  if (
    (source.kind !== 'eval_metric' && source.kind !== 'eval_hard_gate') ||
    typeof source.port !== 'string'
  ) {
    return true;
  }
  const binding = bindings.get(node.inputs[source.port]?.fromPort ?? source.port);
  if (!binding?.guaranteed || !binding.knownRefs?.length) return true;
  return !binding.knownRefs.every(ref => {
    if (ref.kind !== 'eval-report') return false;
    const actual =
      source.kind === 'eval_metric' && typeof source.metric === 'string'
        ? ref.evalReport?.metrics[source.metric]
        : source.kind === 'eval_hard_gate'
          ? ref.evalReport?.hardGatePassed
          : undefined;
    return (
      (source.kind === 'eval_metric' ? typeof actual === 'number' : typeof actual === 'boolean') &&
      routerRulesCompatible(rules, actual)
    );
  });
}

interface IterationState {
  readonly frozenInputs: PortBindings;
  readonly carry: PortBindings;
  readonly incumbent: Incumbent;
}

function iterationStateKey(state: IterationState): string {
  return canonicalJson([
    bindingsKey(state.frozenInputs),
    bindingsKey(state.carry),
    state.incumbent.possible,
    state.incumbent.guaranteed,
    state.incumbent.knownScore ?? null,
    state.incumbent.guaranteedScore ?? null,
    state.incumbent.hasUnknownScore,
    bindingsKey(state.incumbent.bindings),
  ]);
}

function addIterationState(
  node: LoopNode,
  states: Map<string, IterationState>,
  incoming: IterationState,
): void {
  const key = iterationStateKey(incoming);
  if (states.has(key)) return;
  if (states.size < MAX_PROPAGATE_STATES) {
    states.set(key, incoming);
    return;
  }
  // Independently bound the continuation frontier across loop rounds.
  const overflowKey = states.has('overflow') ? 'overflow' : [...states.keys()].at(-1)!;
  const previous = states.get(overflowKey)!;
  states.delete(overflowKey);
  states.set('overflow', {
    frozenInputs: mergeBindings(previous.frozenInputs, incoming.frozenInputs),
    carry: mergeBindings(previous.carry, incoming.carry),
    incumbent: mergeIncumbents(node, previous.incumbent, incoming.incumbent),
  });
}

interface ActiveIteration {
  readonly activation: LoopActivation;
  readonly remainingBody: FlowResult;
}

export class CheckpointFlow {
  readonly nodes = new Map<string, FutureNode>();
  readonly loops = new Map<string, FutureLoop>();
  readonly candidates = new Map<string, Set<string>>();
  private readonly reportEvidence: ReportEvidence;

  constructor(
    private readonly bundle: WorkflowBundle,
    private readonly facts: RunFactsProjection,
    private readonly historyOwners: ReadonlyMap<string, string> = new Map(),
  ) {
    this.reportEvidence = { owners: historyOwners, attributions: checkpointAttributions(facts) };
  }

  private artifactBindings(artifacts: Readonly<Record<string, ArtifactRef>>): PortBindings {
    return new Map(
      Object.entries(artifacts).map(([port, ref]) => {
        const owner =
          ref.producerAttemptId === null
            ? undefined
            : this.historyOwners.get(ref.producerAttemptId);
        return [
          port,
          {
            owners: new Set(owner === undefined ? [] : [owner]),
            knownRefs: [ref],
            guaranteed: true,
          },
        ];
      }),
    );
  }

  private frameBindings(frameId: string): PortBindings {
    // Mirror kernel effectiveArtifacts: later completed activations replace logical ports.
    const frame = this.facts.frames[frameId]!;
    const artifacts = new Map(Object.entries(frame.inputBindings));
    for (const activationId of frame.completedNodeOrder) {
      for (const [port, ref] of Object.entries(
        this.facts.activations[activationId]!.producedArtifacts,
      )) {
        artifacts.set(port, ref);
      }
    }
    return this.artifactBindings(Object.fromEntries(artifacts));
  }

  private propagate(path: readonly GraphPathStep[], starts: readonly FlowStart[]): FlowResult {
    const graph = graphAt(this.bundle, path);
    const pending = new PropagationPending();
    const exits = new OutcomeStates();
    let canPause = false;
    function route(target: EdgeTarget, bindings: PortBindings): void {
      if (target.kind === 'graph_outcome') {
        exits.add(
          target.outcome,
          selectBindings(Object.keys(graph.outcomes[target.outcome]!.outputs), bindings),
        );
      } else {
        pending.add(target.nodeId, bindings);
      }
    }
    for (const start of starts) route(start.target, start.bindings);
    for (const nodeId of graphOrder(graph)) {
      for (const bindings of pending.take(nodeId)) {
        const result = this.transfer(path, nodeId, bindings);
        canPause ||= result.canPause;
        for (const edge of graph.edges) {
          if (edge.from !== nodeId) continue;
          for (const output of result.exits.get(edge.outcome) ?? []) route(edge.to, output);
        }
      }
    }
    return { exits: exits.result(), canPause };
  }

  private entry(path: readonly GraphPathStep[], inputs: PortBindings): FlowResult {
    return this.propagate(path, [
      {
        target: { kind: 'node', nodeId: graphAt(this.bundle, path).entryNodeId },
        bindings: inputs,
      },
    ]);
  }

  private transfer(
    path: readonly GraphPathStep[],
    nodeId: string,
    bindings: PortBindings,
  ): FlowResult {
    const graph = graphAt(this.bundle, path);
    const node = graph.nodes[nodeId]!;
    const location = { graphPath: path, nodeId };
    const key = locationKey(location);
    if (node.kind === 'exec' || node.kind === 'gate') {
      if (node.kind === 'exec') this.nodes.set(key, { ...location, graphId: graph.id, node });
      const exits = new OutcomeStates();
      for (const outcome of node.outcomes) {
        exits.add(outcome, nodeOutputs(node, outcome, bindings, key));
      }
      return {
        exits: exits.result(),
        canPause:
          node.kind === 'gate' ||
          node.activationMode === 'explicit' ||
          (node.runner.id === 'builtin:router' ? routerCanFail(node, this.facts, bindings) : true),
      };
    }
    const childPath = [
      ...path,
      { nodeId, slot: node.kind === 'call' ? ('call' as const) : ('loop_body' as const) },
    ];
    const child =
      node.kind === 'call'
        ? this.mapCall(node, this.entry(childPath, mappedBindings(node.inputMap, bindings)))
        : this.runLoop({ ...location, node }, bindings);
    return {
      exits: mapOutcomeStates(
        child.exits,
        graph.edges.filter(edge => edge.from === nodeId).map(edge => edge.outcome),
        (_outcome, output) => applyChildOutputs(bindings, output),
      ),
      canPause: child.canPause || node.activationMode === 'explicit',
    };
  }

  private mapCall(
    node: Extract<GraphDef['nodes'][string], { kind: 'call' }>,
    child: FlowResult,
  ): FlowResult {
    return {
      exits: mapOutcomeStates(
        child.exits,
        Object.keys(this.bundle.graphs[node.graphDigest]!.outcomes),
        (outcome, output) => mappedBindings(node.outputMaps[outcome] ?? {}, output),
      ),
      canPause: child.canPause,
    };
  }

  private iterationState(
    node: LoopNode,
    parent: PortBindings,
    active?: LoopActivation,
  ): IterationState | null {
    const selection = node.selection;
    let incumbent = emptyIncumbent();
    if (selection.kind === 'best_evaluated') {
      const previous =
        active?.incumbentIndex != null ? active.candidates[active.incumbentIndex] : undefined;
      if (previous) {
        incumbent = {
          bindings: this.artifactBindings({
            [selection.candidateBodyPort]: previous.candidateRef,
            [selection.reportBodyPort]: previous.reportRef,
          }),
          possible: true,
          guaranteed: true,
          hasUnknownScore: previous.objectiveScore === undefined,
          ...scoreFields(previous.objectiveScore, previous.objectiveScore),
        };
      } else if (
        !active &&
        selection.baselineCandidateParentPort !== undefined &&
        selection.baselineReportParentPort !== undefined
      ) {
        const bindings = mappedBindings(
          {
            [selection.candidateBodyPort]: selection.baselineCandidateParentPort,
            [selection.reportBodyPort]: selection.baselineReportParentPort,
          },
          parent,
        );
        const reports = bindings.get(selection.reportBodyPort)?.knownRefs;
        if (
          reports !== undefined &&
          !reports.some(ref => concreteReportOutput(selection, bindings, ref, this.reportEvidence))
        ) {
          return null;
        }
        incumbent = updateIncumbent(node, incumbent, bindings, this.reportEvidence);
      }
    }
    return {
      frozenInputs: active
        ? this.artifactBindings(active.frozenParentInputs)
        : mappedBindings(node.inputMap, parent),
      carry: active ? this.artifactBindings(active.currentCarry) : initialCarry(node, parent),
      incumbent,
    };
  }

  private recordCandidates(loop: FutureLoop, body: FlowResult, incumbent: Incumbent): void {
    const selection = loop.node.selection;
    if (selection.kind !== 'best_evaluated') return;
    const key = locationKey(loop);
    const candidates = this.candidates.get(key) ?? new Set<string>();
    const validExits = [...concreteIterationExits(loop.node, body.exits, this.reportEvidence)];
    for (const bindings of [incumbent.bindings, ...validExits.map(([, output]) => output)]) {
      for (const owner of bindings.get(selection.candidateBodyPort)?.owners ?? [])
        candidates.add(owner);
    }
    this.candidates.set(key, candidates);
  }

  private publishBudgetExit(node: LoopNode, incumbent: Incumbent, exits: OutcomeStates): void {
    publishBest(node, incumbent, exits, 'completed_with_incumbent');
    if (!incumbent.guaranteed) exits.add('no_valid_candidate', new Map());
  }

  private abortCarry(node: LoopNode, state: IterationState): PortBindings {
    const carry = new Map(state.carry);
    for (const [port, spec] of Object.entries(node.carry)) {
      if (spec.acceptAbortFeedback)
        carry.set(port, conditionalOverwrite(carry.get(port), unknownBinding()));
    }
    return carry;
  }

  private completeIteration(
    node: LoopNode,
    state: IterationState,
    body: FlowResult,
    last: boolean,
    exits: OutcomeStates,
  ): IterationState[] {
    const continuing = new Map<string, IterationState>();
    for (const [outcome, output] of concreteIterationExits(node, body.exits, this.reportEvidence)) {
      const incumbent = updateIncumbent(node, state.incumbent, output, this.reportEvidence);
      const target = targetOnExit(node, state.incumbent, output);
      if (target.possible) publishBest(node, incumbent, exits, 'target_met');
      if (target.guaranteed) continue;

      const stop = node.stopOutcomes.includes(outcome);
      if (!stop && !last) {
        addIterationState(node, continuing, {
          ...state,
          carry: continuedCarry(node, outcome, output),
          incumbent,
        });
      } else if (node.selection.kind === 'best_evaluated') {
        this.publishBudgetExit(node, incumbent, exits);
      } else {
        const exit = stop ? outcome : 'budget_exhausted';
        exits.add(exit, mappedBindings(node.selection.outputMaps[exit] ?? {}, output));
      }
    }
    if (body.canPause) {
      if (!last) {
        // Abort skips candidate recording and carries the round's original inputs.
        addIterationState(node, continuing, { ...state, carry: this.abortCarry(node, state) });
      } else if (node.selection.kind === 'best_evaluated') {
        this.publishBudgetExit(node, state.incumbent, exits);
      } else {
        exits.add('aborted_exhausted', new Map());
      }
    }
    return [...continuing.values()];
  }

  private runLoop(loop: FutureLoop, parent: PortBindings, active?: ActiveIteration): FlowResult {
    const { node } = loop;
    const initial = this.iterationState(node, parent, active?.activation);
    if (!initial) return { exits: new OutcomeMap(), canPause: false };
    this.loops.set(locationKey(loop), loop);
    const path = [...loop.graphPath, { nodeId: loop.nodeId, slot: 'loop_body' as const }];
    let states = [initial];
    let canPause = false;
    const exits = new OutcomeStates(
      new Set(
        node.selection.kind === 'best_evaluated'
          ? ['target_met', 'completed_with_incumbent', 'no_valid_candidate']
          : ['budget_exhausted', 'aborted_exhausted'],
      ),
    );
    const max = node.budget.maxIterations;
    let iteration = active?.activation.startedIterations ?? 1;
    let remaining = active?.remainingBody;
    const seenEntries = new Map<string, number>();
    while (iteration <= max && states.length) {
      if (!remaining) {
        const key = canonicalJson(states.map(iterationStateKey));
        const previous = seenEntries.get(key);
        // A repeated abstract entry has already contributed its owners and
        // intermediate exits. Jump whole cycles, keeping the final round exact.
        if (previous !== undefined) {
          const period = iteration - previous;
          iteration += Math.floor((max - iteration) / period) * period;
        }
        seenEntries.set(key, iteration);
      }
      const nextStates = new Map<string, IterationState>();
      for (const state of states) {
        const body =
          remaining ??
          this.entry(path, iterationInputs(node, state.frozenInputs, state.carry, state.incumbent));
        canPause ||= body.canPause;
        this.recordCandidates(loop, body, state.incumbent);
        for (const next of this.completeIteration(node, state, body, iteration === max, exits)) {
          addIterationState(node, nextStates, next);
        }
      }
      states = [...nextStates.values()];
      remaining = undefined;
      iteration++;
    }
    return { exits: exits.result(), canPause };
  }

  private activeLoop(
    checkpoint: RunCheckpoint,
    depth: number,
    path: readonly GraphPathStep[],
    nodeId: string,
  ): LoopActivation {
    const frame = checkpoint.frameChain[depth];
    const activation = frame?.loopActivationId
      ? this.facts.loopActivations[frame.loopActivationId]
      : undefined;
    if (
      !activation ||
      activation.nodeId !== nodeId ||
      canonicalJson(frame?.graphPath) !== canonicalJson([...path, { nodeId, slot: 'loop_body' }]) ||
      activation.startedIterations !== frame?.iteration
    ) {
      throw new Error(`Inconsistent checkpoint loop activation for ${nodeId}`);
    }
    return activation;
  }

  analyze(checkpoint: RunCheckpoint): void {
    const target = checkpoint.frameChain.find(
      frame => frame.frameInstanceId === checkpoint.targetFrameId,
    )!;
    let remaining = this.propagate(target.graphPath, [
      {
        target: checkpoint.nextTarget,
        bindings: this.frameBindings(target.frameInstanceId),
      },
    ]);
    for (let depth = target.graphPath.length; depth > 0; depth--) {
      const step = target.graphPath[depth - 1]!;
      const path = target.graphPath.slice(0, depth - 1);
      const graph = graphAt(this.bundle, path);
      const node = graph.nodes[step.nodeId]!;
      const parent = this.frameBindings(checkpoint.frameChain[depth - 1]!.frameInstanceId);
      const child =
        node.kind === 'call'
          ? this.mapCall(node, remaining)
          : node.kind === 'loop'
            ? this.runLoop({ graphPath: path, nodeId: step.nodeId, node }, parent, {
                activation: this.activeLoop(checkpoint, depth, path, step.nodeId),
                remainingBody: remaining,
              })
            : undefined;
      if (!child) throw new Error('Invalid checkpoint graph path');
      const starts: FlowStart[] = [];
      for (const edge of graph.edges) {
        if (edge.from !== step.nodeId) continue;
        for (const output of child.exits.get(edge.outcome) ?? []) {
          starts.push({ target: edge.to, bindings: applyChildOutputs(parent, output) });
        }
      }
      const tail = this.propagate(path, starts);
      remaining = { exits: tail.exits, canPause: child.canPause || tail.canPause };
    }
  }
}

export function futureLocations(
  bundle: WorkflowBundle,
  checkpoint: RunCheckpoint,
  facts: RunFactsProjection,
) {
  const flow = new CheckpointFlow(bundle, facts);
  flow.analyze(checkpoint);
  return { nodes: [...flow.nodes.values()], loops: [...flow.loops.values()] };
}
