import {
  applyEvents,
  type CompiledEnvelope,
  canonicalJson,
  computeCanonicalDigest,
  type EvalGateSpec,
  type EvolutionProposal,
  evaluateEvalGate,
  type GraphDef,
  type GraphPathStep,
  type LoopActivation,
  type LoopCandidateRecord,
  type LoopNode,
  type RunFactsProjection,
} from '@adf/kernel';
import type { VerifiedEvalManifest } from '@adf/plugin-sdk';
import { type CompareParams, type CompareResult, RpcFault } from '@adf/protocol';
import { verifyEvalManifest } from './execution/eval-manifest.js';
import type { RunSnapshot } from './preview.js';
import type { BlobStore } from './storage/blob-store.js';

export interface ControlledExperimentSpec {
  readonly experimentId: string;
  readonly proposalRef?: { readonly proposalId: string; readonly blobDigest: string };
  readonly sourceRunId: string;
  readonly sourceCheckpointId: string;
  readonly sourceEventSeq: number;
  readonly sourceBundleDigest: string;
  readonly targetLoopPath: readonly GraphPathStep[];
  readonly targetLoopNodeId: string;
  readonly evalSpecManifestDigest: string;
  readonly evalGateSpec: EvalGateSpec;
  readonly permissionPolicyDigest: string;
  readonly generatorPermissionPolicyDigest?: string;
  readonly reportSelectionPolicy: 'final_incumbent_fresh_only' | 'final_incumbent_allow_inherited';
}

const digestPattern = /^[0-9a-f]{64}$/;
const equal = (left: unknown, right: unknown) =>
  canonicalJson(left ?? null) === canonicalJson(right ?? null);

function validGate(gate: EvalGateSpec): boolean {
  return Boolean(
    gate &&
      typeof gate.gateId === 'string' &&
      gate.gateId &&
      digestPattern.test(gate.evalSpecDigest) &&
      typeof gate.objectiveMetric === 'string' &&
      gate.objectiveMetric &&
      ['maximize', 'minimize'].includes(gate.direction) &&
      Number.isFinite(gate.minImprovement) &&
      gate.minImprovement >= 0 &&
      (gate.requireBaselineHardGatePass === undefined ||
        typeof gate.requireBaselineHardGatePass === 'boolean'),
  );
}

export function readExperiment(blobs: BlobStore, digest: string): ControlledExperimentSpec {
  try {
    const spec = JSON.parse(blobs.read(digest).toString('utf8')) as ControlledExperimentSpec;
    if (
      !spec ||
      ![spec.experimentId, spec.sourceRunId, spec.sourceCheckpointId, spec.targetLoopNodeId].every(
        value => typeof value === 'string' && value.length > 0,
      ) ||
      !Number.isSafeInteger(spec.sourceEventSeq) ||
      spec.sourceEventSeq < 1 ||
      ![spec.sourceBundleDigest, spec.evalSpecManifestDigest, spec.permissionPolicyDigest].every(
        value => typeof value === 'string' && digestPattern.test(value),
      ) ||
      (spec.generatorPermissionPolicyDigest !== undefined &&
        (typeof spec.generatorPermissionPolicyDigest !== 'string' ||
          !digestPattern.test(spec.generatorPermissionPolicyDigest))) ||
      !Array.isArray(spec.targetLoopPath) ||
      !spec.targetLoopPath.every(
        step =>
          step && typeof step.nodeId === 'string' && ['call', 'loop_body'].includes(step.slot),
      ) ||
      (spec.proposalRef !== undefined &&
        (!spec.proposalRef ||
          typeof spec.proposalRef.proposalId !== 'string' ||
          !spec.proposalRef.proposalId ||
          typeof spec.proposalRef.blobDigest !== 'string' ||
          !digestPattern.test(spec.proposalRef.blobDigest))) ||
      !validGate(spec.evalGateSpec) ||
      !['final_incumbent_fresh_only', 'final_incumbent_allow_inherited'].includes(
        spec.reportSelectionPolicy,
      )
    ) {
      throw new Error('Invalid experiment fields');
    }
    verifyEvalManifest(blobs, spec.evalSpecManifestDigest);
    blobs.verify(spec.evalGateSpec.evalSpecDigest);
    return spec;
  } catch {
    throw new RpcFault('validation_failed', 'Invalid controlled experiment specification');
  }
}

function matchingLoops(facts: RunFactsProjection, spec: ControlledExperimentSpec) {
  return Object.values(facts.loopActivations).filter(
    loop =>
      loop.nodeId === spec.targetLoopNodeId &&
      equal(facts.frames[loop.frameInstanceId]?.graphPath, spec.targetLoopPath),
  );
}

function budget(loop: LoopActivation) {
  return {
    startedIterations: loop.startedIterations,
    maxIterations: loop.maxIterations,
    remaining: loop.maxIterations - loop.startedIterations,
  };
}

function matchingOrigin(facts: RunFactsProjection, spec: ControlledExperimentSpec) {
  const origin = facts.baseline.forkOrigin;
  return (
    origin?.sourceRunId === spec.sourceRunId &&
    origin.sourceCheckpointId === spec.sourceCheckpointId &&
    origin.sourceEventSeq === spec.sourceEventSeq &&
    origin.sourceBundleDigest === spec.sourceBundleDigest
  );
}

function baseline(facts: RunFactsProjection) {
  const { parameters, entryArtifacts, repositories } = facts.baseline;
  return { parameters, entryArtifacts, repositories: repositories ?? {} };
}

type GetRun = (runId: string) => RunSnapshot;
type Selection = LoopCandidateRecord & { inherited: boolean };

function selection(loop: LoopActivation | undefined, snapshot: RunSnapshot): Selection | undefined {
  if (loop?.status !== 'completed' || loop.incumbentIndex === null) {
    return undefined;
  }
  const candidate = loop.candidates[loop.incumbentIndex];
  return (
    candidate && {
      ...candidate,
      inherited: candidate.recordedSourceRunId !== snapshot.facts.runId,
    }
  );
}

function inIteration(facts: RunFactsProjection, frameId: string, loop: LoopActivation): boolean {
  const iterationFrames = new Set(loop.iterations.map(iteration => iteration.frameInstanceId));
  let frame = facts.frames[frameId];
  while (frame) {
    if (iterationFrames.has(frame.frameInstanceId)) {
      return true;
    }
    frame = frame.parentFrameId === null ? undefined : facts.frames[frame.parentFrameId];
  }
  return false;
}

function sameHistoricalCandidate(left: LoopCandidateRecord, right: LoopCandidateRecord): boolean {
  // Fork remaps active frame IDs. Artifact identity and historical event attribution never change.
  const { iterationFrameId: _leftFrame, ...leftEvidence } = left;
  const { iterationFrameId: _rightFrame, ...rightEvidence } = right;
  return equal(leftEvidence, rightEvidence);
}

function findGeneratorAttempt(facts: RunFactsProjection, attemptId: string, getRun: GetRun) {
  const local = facts.attempts[attemptId];
  if (local) {
    return local;
  }
  const visited = new Set<string>([facts.runId]);
  const ancestorIds = [
    ...(facts.baseline.forkOrigin?.sourceRunId ? [facts.baseline.forkOrigin.sourceRunId] : []),
    ...(facts.baseline.forkOrigin?.ancestorRunIds ?? []),
  ];
  for (const runId of ancestorIds) {
    if (visited.has(runId)) {
      continue;
    }
    visited.add(runId);
    const attempt = getRun(runId).facts.attempts[attemptId];
    if (attempt) {
      return attempt;
    }
  }
  return undefined;
}

function reportEnvelope(
  facts: RunFactsProjection,
  loop: LoopActivation,
  candidate: LoopCandidateRecord,
  manifest: VerifiedEvalManifest,
  spec: ControlledExperimentSpec,
  getRun: GetRun,
): CompiledEnvelope | undefined {
  const { reportRef, candidateRef } = candidate;
  const evaluated = reportRef.evalReport;
  const evaluator = facts.attempts[reportRef.producerAttemptId ?? ''];
  if (
    !evaluated ||
    evaluator?.status !== 'succeeded' ||
    (candidate.iteration !== 0 && !inIteration(facts, evaluator.frameInstanceId, loop)) ||
    !Object.values(evaluator.outputs).some(output => equal(output, reportRef)) ||
    !evaluator.bindings.some(binding => equal(binding.ref, candidateRef))
  ) {
    return undefined;
  }
  let generatorDigest: string | undefined;
  if (candidateRef.producerAttemptId === null) {
    const provenance = candidateRef.meta?.baselineProvenance;
    const verifiedBaseline =
      provenance &&
      typeof provenance === 'object' &&
      !Array.isArray(provenance) &&
      'source' in provenance &&
      manifest.verifiedBaselines?.some(
        entry =>
          entry.candidateDigest === candidateRef.digest &&
          entry.generatorEnvelopeDigest === evaluated.generatorEnvelopeDigest &&
          entry.source === provenance.source,
      );
    if (!verifiedBaseline) {
      return undefined;
    }
    generatorDigest = evaluated.generatorEnvelopeDigest;
  } else {
    const generator = findGeneratorAttempt(facts, candidateRef.producerAttemptId, getRun);
    if (
      generator?.status !== 'succeeded' ||
      !Object.values(generator.outputs).some(output => equal(output, candidateRef)) ||
      computeCanonicalDigest(generator.compiledContext.toolPermissions ?? {}) !==
        (spec.generatorPermissionPolicyDigest ?? spec.permissionPolicyDigest)
    ) {
      return undefined;
    }
    generatorDigest = generator.compiledContext.envelopeDigest;
  }
  if (
    !equal(evaluated.candidatePointer, {
      id: candidateRef.id,
      version: candidateRef.version,
      digest: candidateRef.digest,
    }) ||
    evaluated.generatorEnvelopeDigest !== generatorDigest ||
    evaluated.evaluator.envelopeDigest !== evaluator.compiledContext.envelopeDigest ||
    !equal(evaluator.runner, { id: evaluated.evaluator.id, version: evaluated.evaluator.version })
  ) {
    return undefined;
  }
  return evaluator.compiledContext;
}

function originEvidence(
  selected: Selection,
  snapshot: RunSnapshot,
  loop: LoopActivation,
  startLoop: LoopActivation | undefined,
  getRun: GetRun,
  spec: ControlledExperimentSpec,
  blobs: BlobStore,
  manifest: VerifiedEvalManifest,
) {
  try {
    const { inherited: _inherited, ...selectedCandidate } = selected;
    if (
      selected.inherited &&
      !startLoop?.candidates.some(candidate =>
        sameHistoricalCandidate(candidate, selectedCandidate),
      )
    ) {
      return undefined;
    }
    const source = getRun(selected.recordedSourceRunId);
    const event = source.events.find(event => event.eventSeq === selected.recordedEventSeq);
    if (
      event?.kind !== 'LoopCandidateRecorded' ||
      (!selected.inherited && event.loopActivationId !== loop.loopActivationId)
    ) {
      return undefined;
    }
    const sourceLoop = source.facts.loopActivations[event.loopActivationId];
    if (
      !sourceLoop ||
      !matchingLoops(source.facts, spec).includes(sourceLoop) ||
      !sameHistoricalCandidate(selectedCandidate, event.candidate) ||
      (selected.inherited &&
        !snapshot.facts.baseline.forkOrigin?.ancestorRunIds?.includes(source.facts.runId) &&
        snapshot.facts.baseline.forkOrigin?.sourceRunId !== source.facts.runId)
    ) {
      return undefined;
    }
    if (
      blobs.read(selected.reportRef.digest).toString('utf8') !==
      canonicalJson(selected.reportRef.evalReport)
    ) {
      return undefined;
    }
    return reportEnvelope(source.facts, sourceLoop, event.candidate, manifest, spec, getRun);
  } catch {
    return undefined;
  }
}

function envelopeMatches(
  envelope: CompiledEnvelope | undefined,
  spec: ControlledExperimentSpec,
): boolean {
  return Boolean(
    envelope &&
      (envelope.payload.config as Record<string, unknown> | undefined)?.evalSpecDigest ===
        spec.evalSpecManifestDigest &&
      computeCanonicalDigest(envelope.toolPermissions ?? {}) === spec.permissionPolicyDigest,
  );
}

function producerKey(path: readonly GraphPathStep[], nodeId: string): string {
  return canonicalJson([path, nodeId]);
}

interface ProducerBinding {
  readonly owners: ReadonlySet<string>;
  readonly guaranteed: boolean;
}

type ProducerBindings = Map<string, ProducerBinding>;
const MAX_PRODUCER_STATES = 2048;
interface ProducerFlowResult {
  readonly exits: ProducerExits;
  readonly canPause: boolean;
}

function mergeProducerBindings(
  left: ProducerBindings | undefined,
  right: ProducerBindings,
): ProducerBindings {
  if (!left) return new Map(right);
  const ports = new Set([...left.keys(), ...right.keys()]);
  return new Map(
    [...ports].map(port => {
      const previous = left.get(port);
      const incoming = right.get(port);
      return [
        port,
        {
          owners: new Set([...(previous?.owners ?? []), ...(incoming?.owners ?? [])]),
          guaranteed: previous?.guaranteed === true && incoming?.guaranteed === true,
        },
      ];
    }),
  );
}

function applyProducerOutputs(
  parent: ProducerBindings,
  output: ProducerBindings,
): ProducerBindings {
  const next = new Map(parent);
  for (const [port, incoming] of output) {
    const existing = parent.get(port);
    next.set(
      port,
      incoming.guaranteed || !existing
        ? incoming
        : {
            owners: new Set([...existing.owners, ...incoming.owners]),
            guaranteed: existing.guaranteed,
          },
    );
  }
  return next;
}

function mapProducerBindings(
  mapping: Readonly<Record<string, string>>,
  source: ProducerBindings,
): ProducerBindings {
  const mapped: ProducerBindings = new Map();
  for (const [port, sourcePort] of Object.entries(mapping)) {
    const binding = source.get(sourcePort);
    if (binding) mapped.set(port, binding);
  }
  return mapped;
}

function producerOrder(graph: GraphDef): string[] {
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

function producerNodeOutputs(
  node: GraphDef['nodes'][string],
  outcome: string,
  bindings: ProducerBindings,
  owner: string,
): ProducerBindings {
  const output: ProducerBindings = new Map();
  if (node.kind === 'exec') {
    for (const port of Object.keys(node.outputs))
      output.set(port, { owners: new Set([owner]), guaranteed: true });
  } else if (node.kind === 'gate' && outcome === 'pass') {
    for (const port of node.publishApprovedInputs ?? Object.keys(node.inputs)) {
      const source = bindings.get(node.inputs[port]!.fromPort ?? port);
      if (source) output.set(port, source);
    }
  } else if (node.kind === 'gate' && outcome === 'reject' && node.rejectFeedbackOutput) {
    output.set(node.rejectFeedbackOutput.port, { owners: new Set(), guaranteed: false });
  }
  return output;
}

function producerBindingsKey(bindings: ProducerBindings): string {
  return canonicalJson(
    [...bindings.keys()].sort().map(port => {
      const binding = bindings.get(port)!;
      return [port, binding.guaranteed, [...binding.owners].sort()];
    }),
  );
}

class BoundedProducerStates<State> {
  protected readonly states = new Map<string, Map<string, State>>();
  private admitted = 0;
  private coalesced = false;

  constructor(
    private readonly key: (state: State) => string,
    protected readonly merge: (left: State | undefined, right: State) => State,
  ) {}

  private addMerged(location: string, state: State): void {
    const previous = this.states.get(location)?.values().next().value;
    this.states.set(location, new Map([['merged', this.merge(previous, state)]]));
  }

  get widened(): boolean {
    return this.coalesced;
  }

  coalesce(): void {
    if (this.coalesced) return;
    this.coalesced = true;
    for (const [location, alternatives] of this.states) {
      let merged: State | undefined;
      for (const state of alternatives.values()) merged = this.merge(merged, state);
      if (merged !== undefined) this.states.set(location, new Map([['merged', merged]]));
    }
  }

  add(location: string, state: State): void {
    if (this.coalesced) {
      this.addMerged(location, state);
      return;
    }
    const alternatives = this.states.get(location) ?? new Map<string, State>();
    const key = this.key(state);
    if (alternatives.has(key)) return;
    if (this.admitted >= MAX_PRODUCER_STATES) {
      // Retain correlations until the work budget is exhausted.
      this.coalesce();
      this.addMerged(location, state);
      return;
    }
    alternatives.set(key, state);
    this.states.set(location, alternatives);
    this.admitted++;
  }

  get(location: string): State[] {
    return [...(this.states.get(location)?.values() ?? [])];
  }

  take(location: string): State[] {
    const states = this.get(location);
    this.states.delete(location);
    return states;
  }
}

class ProducerExits extends BoundedProducerStates<ProducerBindings> {
  private overflow?: ProducerBindings;

  constructor(private readonly retainedOutcomes: ReadonlySet<string> = new Set()) {
    super(producerBindingsKey, mergeProducerBindings);
  }

  override add(outcome: string, bindings: ProducerBindings): void {
    if (this.overflow && !this.states.has(outcome) && !this.retainedOutcomes.has(outcome)) {
      this.overflow = this.merge(this.overflow, bindings);
      return;
    }
    super.add(outcome, bindings);
    if (this.states.size + (this.overflow ? 1 : 0) <= MAX_PRODUCER_STATES) return;
    // Spill labels but keep the two loop control outcomes separate from
    // ordinary mapped returns, so abort cannot weaken every stop binding.
    this.coalesce();
    const excess = this.states.size - (MAX_PRODUCER_STATES - 1);
    const spilled = [...this.states.keys()]
      .reverse()
      .filter(label => !this.retainedOutcomes.has(label))
      .slice(0, excess);
    for (const label of spilled) {
      for (const state of super.get(label)) this.overflow = this.merge(this.overflow, state);
      this.states.delete(label);
    }
  }

  override get(outcome: string): ProducerBindings[] {
    if (this.states.has(outcome)) return super.get(outcome);
    return this.overflow && !this.retainedOutcomes.has(outcome) ? [this.overflow] : [];
  }

  *entries(declaredOutcomes: readonly string[]): Iterable<[string, ProducerBindings]> {
    const outcomes = this.overflow
      ? new Set([...this.states.keys(), ...declaredOutcomes])
      : this.states.keys();
    for (const outcome of outcomes) {
      for (const bindings of this.get(outcome)) yield [outcome, bindings];
    }
  }
}

interface ProducerIteration {
  readonly carry: ProducerBindings;
  readonly incumbent: ProducerBindings;
}

function mergeProducerIterations(
  left: ProducerIteration | undefined,
  right: ProducerIteration,
): ProducerIteration {
  return {
    carry: mergeProducerBindings(left?.carry, right.carry),
    incumbent: mergeProducerBindings(left?.incumbent, right.incumbent),
  };
}

function producerIterationKey(state: ProducerIteration): string {
  return canonicalJson([producerBindingsKey(state.carry), producerBindingsKey(state.incumbent)]);
}

function producerIterations(): BoundedProducerStates<ProducerIteration> {
  return new BoundedProducerStates(producerIterationKey, mergeProducerIterations);
}

function initialProducerIteration(node: LoopNode, parent: ProducerBindings): ProducerIteration {
  const carry = mapProducerBindings(
    Object.fromEntries(
      Object.entries(node.carry).flatMap(([port, spec]) =>
        spec.initialFromParentPort === undefined ? [] : [[port, spec.initialFromParentPort]],
      ),
    ),
    parent,
  );
  const selection = node.selection;
  const incumbent =
    selection.kind === 'best_evaluated' &&
    selection.baselineCandidateParentPort !== undefined &&
    selection.baselineReportParentPort !== undefined
      ? mapProducerBindings(
          {
            [selection.candidateBodyPort]: selection.baselineCandidateParentPort,
            [selection.reportBodyPort]: selection.baselineReportParentPort,
          },
          parent,
        )
      : new Map<string, ProducerBinding>();
  return { carry, incumbent };
}

function producerIterationInputs(
  node: LoopNode,
  frozen: ProducerBindings,
  state: ProducerIteration,
): ProducerBindings {
  const inputs = new Map([...frozen, ...state.carry]);
  const selection = node.selection;
  if (selection.kind === 'best_evaluated') {
    for (const [port, sourcePort] of [
      [selection.injectIncumbentCandidatePort, selection.candidateBodyPort],
      [selection.injectIncumbentReportPort, selection.reportBodyPort],
    ] as const) {
      const source = state.incumbent.get(sourcePort);
      // Evaluation eligibility is unknown in this static flow.
      if (port !== undefined && source) inputs.set(port, { ...source, guaranteed: false });
    }
  }
  return inputs;
}

function continuedProducerCarry(
  node: LoopNode,
  outcome: string,
  output: ProducerBindings,
): ProducerBindings {
  const carry: ProducerBindings = new Map();
  for (const [port, spec] of Object.entries(node.carry)) {
    const mapping = spec.fromBodyOutputPort;
    const sourcePort = typeof mapping === 'string' ? mapping : mapping?.[outcome];
    const source = sourcePort === undefined ? undefined : output.get(sourcePort);
    if (source) carry.set(port, source);
  }
  return carry;
}

function publishProducerBest(
  node: LoopNode,
  incumbent: ProducerBindings,
  exits: ProducerExits,
  outcome: string,
): void {
  const selection = node.selection;
  if (selection.kind !== 'best_evaluated') return;
  if (!incumbent.has(selection.candidateBodyPort)) return;
  const output = mapProducerBindings(
    {
      [selection.bestCandidateParentPort]: selection.candidateBodyPort,
      [selection.bestReportParentPort]: selection.reportBodyPort,
    },
    incumbent,
  );
  for (const [port, binding] of output) output.set(port, { ...binding, guaranteed: true });
  exits.add(outcome, output);
}

class CandidateProducers {
  private readonly locations = new Set<string>();

  constructor(
    private readonly facts: RunFactsProjection,
    private readonly targetPath: readonly GraphPathStep[],
  ) {}

  private graphFlow(
    graphDigest: string,
    path: readonly GraphPathStep[],
    input: ProducerBindings,
  ): ProducerFlowResult {
    const graph = this.facts.bundle.graphs[graphDigest]!;
    const pending = new BoundedProducerStates(producerBindingsKey, mergeProducerBindings);
    pending.add(graph.entryNodeId, input);
    const exits = new ProducerExits();
    let canPause = false;
    for (const nodeId of producerOrder(graph)) {
      for (const bindings of pending.take(nodeId)) {
        const result = this.nodeFlow(graphDigest, path, nodeId, bindings);
        canPause ||= result.canPause;
        for (const edge of graph.edges) {
          if (edge.from !== nodeId) continue;
          for (const output of result.exits.get(edge.outcome)) {
            const next = applyProducerOutputs(bindings, output);
            if (edge.to.kind === 'node') {
              pending.add(edge.to.nodeId, next);
            } else {
              const returned: ProducerBindings = new Map();
              for (const port of Object.keys(graph.outcomes[edge.to.outcome]!.outputs)) {
                returned.set(port, {
                  owners: next.get(port)?.owners ?? new Set(),
                  guaranteed: true,
                });
              }
              exits.add(edge.to.outcome, returned);
            }
          }
        }
      }
    }
    return { exits, canPause };
  }

  private nodeFlow(
    graphDigest: string,
    path: readonly GraphPathStep[],
    nodeId: string,
    bindings: ProducerBindings,
  ): ProducerFlowResult {
    const node = this.facts.bundle.graphs[graphDigest]!.nodes[nodeId]!;
    if (node.kind === 'loop')
      return this.loopFlow(node, [...path, { nodeId, slot: 'loop_body' }], bindings);
    const exits = new ProducerExits();
    if (node.kind === 'call') {
      const child = this.graphFlow(
        node.graphDigest,
        [...path, { nodeId, slot: 'call' }],
        mapProducerBindings(node.inputMap, bindings),
      );
      for (const [outcome, output] of child.exits.entries(
        Object.keys(this.facts.bundle.graphs[node.graphDigest]!.outcomes),
      ))
        exits.add(outcome, mapProducerBindings(node.outputMaps[outcome] ?? {}, output));
      return { exits, canPause: child.canPause || node.activationMode === 'explicit' };
    }
    for (const outcome of node.outcomes)
      exits.add(outcome, producerNodeOutputs(node, outcome, bindings, producerKey(path, nodeId)));
    return { exits, canPause: true };
  }

  private recordCandidate(
    node: LoopNode,
    path: readonly GraphPathStep[],
    output: ProducerBindings,
  ): void {
    if (node.selection.kind !== 'best_evaluated' || !equal(path, this.targetPath)) return;
    for (const owner of output.get(node.selection.candidateBodyPort)?.owners ?? [])
      this.locations.add(owner);
  }

  private completeProducerIteration(
    node: LoopNode,
    path: readonly GraphPathStep[],
    state: ProducerIteration,
    body: ProducerFlowResult,
    last: boolean,
    exits: ProducerExits,
    continuing: BoundedProducerStates<ProducerIteration>,
  ): void {
    for (const [outcome, output] of body.exits.entries([
      ...node.continueOutcomes,
      ...node.stopOutcomes,
    ])) {
      this.recordCandidate(node, path, output);
      const selection = node.selection;
      const incumbent =
        selection.kind === 'best_evaluated'
          ? mergeProducerBindings(
              state.incumbent,
              mapProducerBindings(
                {
                  [selection.candidateBodyPort]: selection.candidateBodyPort,
                  [selection.reportBodyPort]: selection.reportBodyPort,
                },
                output,
              ),
            )
          : state.incumbent;
      if (selection.kind === 'best_evaluated' && selection.targetThreshold !== undefined)
        publishProducerBest(node, incumbent, exits, 'target_met');
      const stop = node.stopOutcomes.includes(outcome);
      if (!stop && !last) {
        continuing.add('round', {
          carry: continuedProducerCarry(node, outcome, output),
          incumbent,
        });
      } else if (selection.kind === 'best_evaluated') {
        publishProducerBest(node, incumbent, exits, 'completed_with_incumbent');
        exits.add('no_valid_candidate', new Map());
      } else {
        const exit = stop ? outcome : 'budget_exhausted';
        exits.add(exit, mapProducerBindings(selection.outputMaps[exit] ?? {}, output));
      }
    }
    if (body.canPause) {
      if (!last) {
        const feedback: ProducerBindings = new Map();
        for (const [port, spec] of Object.entries(node.carry))
          if (spec.acceptAbortFeedback)
            feedback.set(port, { owners: new Set(), guaranteed: false });
        continuing.add('round', {
          ...state,
          carry: applyProducerOutputs(state.carry, feedback),
        });
      } else if (node.selection.kind === 'best_evaluated') {
        publishProducerBest(node, state.incumbent, exits, 'completed_with_incumbent');
        exits.add('no_valid_candidate', new Map());
      } else {
        exits.add('aborted_exhausted', new Map());
      }
    }
  }

  private loopFlow(
    node: LoopNode,
    path: readonly GraphPathStep[],
    parent: ProducerBindings,
  ): ProducerFlowResult {
    const frozen = mapProducerBindings(node.inputMap, parent);
    const initial = initialProducerIteration(node, parent);
    let states = [initial];
    const exits = new ProducerExits(
      new Set(
        node.selection.kind === 'best_evaluated'
          ? ['target_met', 'completed_with_incumbent', 'no_valid_candidate']
          : ['budget_exhausted', 'aborted_exhausted'],
      ),
    );
    const history = producerIterations();
    const seenEntries = new Map<string, number>();
    let canPause = node.activationMode === 'explicit';
    const max = node.budget.maxIterations;
    this.recordCandidate(node, path, initial.incumbent);
    for (let iteration = 1; iteration <= max && states.length; iteration++) {
      const key = computeCanonicalDigest(states.map(producerIterationKey).sort());
      const previous = seenEntries.get(key);
      if (previous !== undefined) {
        const period = iteration - previous;
        iteration += Math.floor((max - iteration) / period) * period;
      }
      if (seenEntries.size < MAX_PRODUCER_STATES) seenEntries.set(key, iteration);
      const continuing = producerIterations();
      for (const state of states) {
        const body = this.graphFlow(
          node.bodyGraphDigest,
          path,
          producerIterationInputs(node, frozen, state),
        );
        canPause ||= body.canPause;
        this.completeProducerIteration(
          node,
          path,
          state,
          body,
          iteration === max,
          exits,
          continuing,
        );
      }
      states = continuing.get('round');
      if (!states.length) break;
      // Preserve per-round alternatives until the finite-state history exceeds
      // its budget; then widen over all continuing states to converge safely.
      for (const state of states) history.add('round', state);
      if (seenEntries.size >= MAX_PRODUCER_STATES || continuing.widened) history.coalesce();
      if (history.widened) {
        states = history.get('round');
        if (computeCanonicalDigest(states.map(producerIterationKey).sort()) === key)
          iteration = max - 1;
      }
    }
    return { exits, canPause };
  }

  collect(): ReadonlySet<string> {
    const root = this.facts.frames[this.facts.rootFrameId];
    const artifacts = root?.inputBindings ?? this.facts.baseline.entryArtifacts;
    const inputs: ProducerBindings = new Map(
      Object.keys(artifacts).map(port => [port, { owners: new Set<string>(), guaranteed: true }]),
    );
    this.graphFlow(this.facts.bundle.entry, [], inputs);
    return this.locations;
  }
}

function loopBodyHasAdapter(snapshot: RunSnapshot, bodyGraphDigest: string): boolean {
  const queue = [bodyGraphDigest];
  const seen = new Set<string>();
  while (queue.length) {
    const graphDigest = queue.pop()!;
    if (seen.has(graphDigest)) continue;
    seen.add(graphDigest);
    const graph = snapshot.facts.bundle.graphs[graphDigest];
    if (!graph) continue;
    for (const node of Object.values(graph.nodes)) {
      if (node.kind === 'exec' && (node.runner.id === 'agy' || node.runner.id === 'codex')) {
        return true;
      }
      if (node.kind === 'call') {
        queue.push(node.graphDigest);
      } else if (node.kind === 'loop') {
        queue.push(node.bodyGraphDigest);
      }
    }
  }
  return false;
}

function policiesMatch(
  snapshot: RunSnapshot,
  loop: LoopActivation,
  spec: ControlledExperimentSpec,
  getRun: GetRun,
) {
  const enclosingFrame = snapshot.facts.frames[loop.frameInstanceId];
  const enclosingGraph = enclosingFrame
    ? snapshot.facts.bundle.graphs[enclosingFrame.graphDigest]
    : undefined;
  const loopNode = enclosingGraph?.nodes[loop.nodeId];
  const isAdapter = (runnerId: string) => runnerId === 'agy' || runnerId === 'codex';
  let hasAdapterGenerator =
    loopNode?.kind === 'loop' && loopBodyHasAdapter(snapshot, loopNode.bodyGraphDigest);
  const generatorPolicy = spec.generatorPermissionPolicyDigest ?? spec.permissionPolicyDigest;
  const candidateAttemptIds = new Set<string>();
  for (const candidate of loop.candidates) {
    const attemptId = candidate.candidateRef.producerAttemptId;
    if (attemptId === null) continue;
    // Even losing candidates are part of the controlled experiment.
    const attempt = findGeneratorAttempt(snapshot.facts, attemptId, getRun);
    if (
      attempt?.status !== 'succeeded' ||
      !Object.values(attempt.outputs).some(output => equal(output, candidate.candidateRef)) ||
      computeCanonicalDigest(attempt.compiledContext.toolPermissions ?? {}) !== generatorPolicy
    ) {
      return false;
    }
    hasAdapterGenerator ||= isAdapter(attempt.runner.id);
    candidateAttemptIds.add(attemptId);
  }
  const staticProducers =
    !hasAdapterGenerator && generatorPolicy !== spec.permissionPolicyDigest && enclosingFrame
      ? new CandidateProducers(snapshot.facts, [
          ...enclosingFrame.graphPath,
          { nodeId: loop.nodeId, slot: 'loop_body' },
        ]).collect()
      : new Set<string>();
  const attempts = Object.values(snapshot.facts.attempts).filter(attempt =>
    inIteration(snapshot.facts, attempt.frameInstanceId, loop),
  );
  return attempts.every(attempt => {
    if (!('compiledContext' in attempt) || !attempt.compiledContext) {
      return attempt.status === 'compile_failed' || attempt.status === 'cancelled';
    }
    const frame = snapshot.facts.frames[attempt.frameInstanceId];
    const generator =
      isAdapter(attempt.runner.id) ||
      candidateAttemptIds.has(attempt.id) ||
      (!hasAdapterGenerator &&
        frame !== undefined &&
        staticProducers.has(producerKey(frame.graphPath, attempt.nodeId)));
    const expected = generator ? generatorPolicy : spec.permissionPolicyDigest;
    return (
      computeCanonicalDigest(attempt.compiledContext.toolPermissions ?? {}) === expected &&
      (attempt.runner.id !== 'shell-evaluator' || envelopeMatches(attempt.compiledContext, spec))
    );
  });
}

function sourceCheckpoint(spec: ControlledExperimentSpec, getRun: GetRun) {
  try {
    const source = getRun(spec.sourceRunId);
    const checkpoint = source.facts.checkpoints[spec.sourceCheckpointId];
    if (
      !checkpoint?.resumable ||
      checkpoint.sourceEventSeq !== spec.sourceEventSeq ||
      checkpoint.sourceBundleDigest !== spec.sourceBundleDigest ||
      checkpoint.sourceRunId !== spec.sourceRunId
    ) {
      return undefined;
    }
    return applyEvents(
      null,
      source.events.filter(event => event.eventSeq <= spec.sourceEventSeq),
    );
  } catch {
    return undefined;
  }
}

function freshLoopStart(snapshot: RunSnapshot, loop: LoopActivation): LoopActivation | undefined {
  const openings = snapshot.events.filter(
    event => event.kind === 'LoopOpened' && event.loop.loopActivationId === loop.loopActivationId,
  );
  const opening = openings[0];
  if (openings.length !== 1 || opening?.kind !== 'LoopOpened') {
    return undefined;
  }
  const initial = opening.loop;
  if (
    initial.nodeId !== loop.nodeId ||
    initial.frameInstanceId !== loop.frameInstanceId ||
    initial.startedIterations !== 0 ||
    initial.iterations.length !== 0 ||
    initial.candidates.length !== 0 ||
    initial.incumbentIndex !== null ||
    initial.maxIterations !== loop.maxIterations ||
    (loop.iterations.length > 0 && loop.iterations[0]?.iteration !== 1) ||
    loop.candidates.some(candidate => candidate.recordedSourceRunId !== snapshot.facts.runId)
  ) {
    return undefined;
  }
  return initial;
}

function loopControls(
  sides: readonly RunSnapshot[],
  spec: ControlledExperimentSpec,
  source?: RunFactsProjection,
) {
  const loops = sides.map(side => matchingLoops(side.facts, spec));
  const starts = sides.map(side => matchingLoops(applyEvents(null, side.events.slice(0, 1)), spec));
  const sourceLoops = source ? matchingLoops(source, spec) : [];
  const sourceBudget = sourceLoops.length === 1 ? budget(sourceLoops[0]!) : null;
  const preLoop = sourceLoops.length === 0 && starts.every(matches => matches.length === 0);
  const startBudgets = preLoop
    ? loops.map((matches, index) => {
        const initial =
          matches.length === 1 ? freshLoopStart(sides[index]!, matches[0]!) : undefined;
        return initial ? budget(initial) : null;
      })
    : starts.map(matches => (matches.length === 1 ? budget(matches[0]!) : null));
  const endBudgets = loops.map(matches => (matches.length === 1 ? budget(matches[0]!) : null));
  let reason: string | undefined;
  if ([...loops, ...starts, sourceLoops].some(matches => matches.length > 1)) {
    reason = 'loop_instance_ambiguous';
  } else if (
    loops.some(matches => matches.length !== 1) ||
    (!preLoop &&
      (starts.some(matches => matches.length !== 1) || (source && sourceLoops.length !== 1)))
  ) {
    reason = 'loop_instance_not_found';
  } else if (
    (preLoop && startBudgets.some(value => value === null)) ||
    !equal(startBudgets[0], startBudgets[1]) ||
    (sourceBudget !== null && !equal(startBudgets[0], sourceBudget))
  ) {
    reason = 'loop_budget_mismatch';
  }
  return {
    loops,
    starts,
    reason,
    evidence: {
      sourceBudget,
      startBudgets,
      endBudgets,
      loopCounts: loops.map(matches => matches.length),
    },
  };
}

type Check = (name: string, valid: boolean, evidence?: unknown, reason?: string) => void;

function validProposal(value: unknown): value is EvolutionProposal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proposal = value as Partial<EvolutionProposal>;
  return (
    typeof proposal.proposalId === 'string' &&
    proposal.proposalId.length > 0 &&
    typeof proposal.targetChangeSummary === 'string' &&
    Array.isArray(proposal.evidenceRunIds) &&
    proposal.evidenceRunIds.every(id => typeof id === 'string' && id.length > 0) &&
    [proposal.baselineBundleDigest, proposal.proposedBundleDigest, proposal.evalSpecDigest].every(
      digest => typeof digest === 'string' && digestPattern.test(digest),
    )
  );
}

function checkProposal(
  check: Check,
  sides: readonly [RunSnapshot, RunSnapshot],
  spec: ControlledExperimentSpec,
  blobs: BlobStore,
) {
  const ref = spec.proposalRef;
  if (!ref) {
    return;
  }
  const evidence = { proposalId: ref.proposalId, proposalDigest: ref.blobDigest };
  let bytes: Buffer;
  try {
    bytes = blobs.read(ref.blobDigest);
  } catch {
    check('proposal_attribution', false, evidence, 'proposal_not_found');
    return;
  }
  let proposal: unknown;
  try {
    proposal = JSON.parse(bytes.toString('utf8'));
  } catch {
    check('proposal_attribution', false, evidence, 'proposal_invalid');
    return;
  }
  if (!validProposal(proposal)) {
    check('proposal_attribution', false, evidence, 'proposal_invalid');
    return;
  }
  const [baseline, proposed] = sides.map(side => side.events[0]);
  check(
    'proposal_mismatch',
    proposal.proposalId === ref.proposalId &&
      proposed?.kind === 'RunInitialized' &&
      proposed.baseline.forkOrigin?.proposalId === proposal.proposalId,
    evidence,
  );
  check(
    'proposal_eval_spec_mismatch',
    proposal.evalSpecDigest === spec.evalGateSpec.evalSpecDigest,
  );
  check(
    'proposal_bundle_mismatch',
    baseline?.kind === 'RunInitialized' &&
      proposed?.kind === 'RunInitialized' &&
      baseline.bundle.bundleDigest === proposal.baselineBundleDigest &&
      proposed.bundle.bundleDigest === proposal.proposedBundleDigest &&
      sides[0].facts.baseline.bundleDigest === proposal.baselineBundleDigest &&
      sides[1].facts.baseline.bundleDigest === proposal.proposedBundleDigest,
  );
}

function checkRunControls(
  check: Check,
  sides: readonly [RunSnapshot, RunSnapshot],
  spec: ControlledExperimentSpec,
  params: CompareParams,
  experimentDigest: (runId: string) => string | undefined,
  source: RunFactsProjection | undefined,
) {
  const [left, right] = sides;
  check(
    'distinct_debug_runs',
    left.facts.runId !== right.facts.runId &&
      sides.every(side => side.facts.baseline.runMode === 'debug'),
  );
  check(
    'experiment_binding_mismatch',
    sides.every(side => experimentDigest(side.facts.runId) === params.experimentSpecDigest) &&
      (params.evalGateSpec === undefined || equal(params.evalGateSpec, spec.evalGateSpec)),
  );
  check(
    'fork_origin_mismatch',
    Boolean(source) && sides.every(side => matchingOrigin(side.facts, spec)),
  );
  check('baseline_mismatch', equal(baseline(left.facts), baseline(right.facts)));
}

function checkSelections(
  check: Check,
  sides: readonly RunSnapshot[],
  controls: ReturnType<typeof loopControls>,
  spec: ControlledExperimentSpec,
  getRun: GetRun,
  blobs: BlobStore,
  manifest: VerifiedEvalManifest,
) {
  const selected = sides.map((side, index) =>
    selection(controls.loops[index]?.length === 1 ? controls.loops[index]?.[0] : undefined, side),
  );
  const envelopes = selected.map(
    (candidate, index) =>
      candidate &&
      originEvidence(
        candidate,
        sides[index]!,
        controls.loops[index]![0]!,
        controls.starts[index]?.[0],
        getRun,
        spec,
        blobs,
        manifest,
      ),
  );
  check(
    'eval_manifest_or_policy_mismatch',
    envelopes.every(envelope => envelopeMatches(envelope, spec)) &&
      sides.every(
        (side, index) =>
          controls.loops[index]?.length === 1 &&
          policiesMatch(side, controls.loops[index]![0]!, spec, getRun),
      ),
    {
      expectedManifest: spec.evalSpecManifestDigest,
      expectedPolicy: spec.permissionPolicyDigest,
      expectedGeneratorPolicy: spec.generatorPermissionPolicyDigest ?? spec.permissionPolicyDigest,
      observed: envelopes.map(envelope =>
        envelope
          ? {
              manifest: (envelope.payload.config as Record<string, unknown>).evalSpecDigest,
              policy: computeCanonicalDigest(envelope.toolPermissions ?? {}),
            }
          : null,
      ),
    },
  );
  check(
    'report_selection_mismatch',
    selected.every(
      (candidate, index) =>
        candidate &&
        envelopes[index] &&
        (!candidate.inherited || spec.reportSelectionPolicy === 'final_incumbent_allow_inherited'),
    ),
    { policy: spec.reportSelectionPolicy, selected },
  );
  check(
    'eval_spec_digest_mismatch',
    selected.every(
      candidate =>
        candidate?.reportRef.evalReport?.evalSpecDigest === spec.evalGateSpec.evalSpecDigest,
    ),
    {
      expected: spec.evalGateSpec.evalSpecDigest,
      observed: selected.map(candidate => candidate?.reportRef.evalReport?.evalSpecDigest ?? null),
    },
  );
  return selected;
}

export function compareRuns(
  params: CompareParams,
  blobs: BlobStore,
  getRun: GetRun,
  experimentDigest: (runId: string) => string | undefined,
): CompareResult {
  const left = getRun(params.baselineRunId);
  const right = getRun(params.proposedRunId);
  let spec: ControlledExperimentSpec;
  let manifest: VerifiedEvalManifest;
  try {
    spec = readExperiment(blobs, params.experimentSpecDigest);
    manifest = verifyEvalManifest(blobs, spec.evalSpecManifestDigest);
  } catch {
    return { comparable: false, reasons: ['invalid_experiment_spec'], controlEvidence: {} };
  }
  const reasons: string[] = [];
  const controlEvidence: Record<string, unknown> = spec.proposalRef
    ? { proposalId: spec.proposalRef.proposalId, proposalDigest: spec.proposalRef.blobDigest }
    : {};
  const check: Check = (name, valid, evidence = valid, reason = name) => {
    controlEvidence[name] = { valid, evidence };
    if (!valid) {
      reasons.push(reason);
    }
  };
  const sides = [left, right] as const;
  const source = sourceCheckpoint(spec, getRun);
  checkRunControls(check, sides, spec, params, experimentDigest, source);
  checkProposal(check, sides, spec, blobs);
  const controls = loopControls(sides, spec, source);
  check('loop_budget_mismatch', controls.reason === undefined, controls.evidence, controls.reason);
  const selected = checkSelections(check, sides, controls, spec, getRun, blobs, manifest);
  const selections = {
    baselineSelection: selected[0] ?? null,
    proposedSelection: selected[1] ?? null,
  };
  return {
    comparable: reasons.length === 0,
    reasons,
    controlEvidence,
    ...selections,
    ...(reasons.length
      ? {}
      : {
          verdict: evaluateEvalGate(
            spec.evalGateSpec,
            selected[0]!.reportRef,
            selected[1]!.reportRef,
          ),
        }),
  };
}
