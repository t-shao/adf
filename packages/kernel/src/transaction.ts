import { computeCanonicalDigest } from './digest.js';
import { projectLoopScore } from './loop-score.js';
import { applyEvents, resolveGraphOutputs } from './reducer.js';
import type {
  ActionIntent,
  AdvanceMeta,
  AdvanceResult,
  ArtifactRef,
  Attempt,
  AttemptAttribution,
  BestEvaluatedSelection,
  Binding,
  CallFrame,
  CompiledEnvelope,
  EdgeDef,
  EdgeTarget,
  ExecStepNode,
  ForkDiagnostic,
  GraphDef,
  GraphPathStep,
  KernelEvent,
  KernelEventBase,
  LoopActivation,
  LoopCandidateRecord,
  LoopNode,
  NodeActivation,
  NodeDef,
  RunFactsProjection,
  WaitingReason,
} from './types.js';
import {
  cmp,
  compatible,
  computeBindingDigest,
  effectiveArtifacts,
  entries,
  own,
  record,
  samePointer,
  validArtifact,
} from './utils.js';
import { carryPort } from './validator.js';

type EventData<E = KernelEvent> = E extends KernelEvent ? Omit<E, keyof KernelEventBase> : never;
export type Artifacts = Readonly<Record<string, ArtifactRef>>;
type BindingProblem = {
  code: 'missing_required_input' | 'lineage_mismatch';
  port: string;
  message: string;
};
type BindResult = { ok: true; bindings: Binding[] } | { ok: false; problem: BindingProblem };
export const accepted = { accepted: true } as const;
export const equalDigest = (left: unknown, right: unknown) =>
  computeCanonicalDigest(left) === computeCanonicalDigest(right);
export const sameKeys = (left: object, right: object) =>
  Object.keys(left).length === Object.keys(right).length &&
  Object.keys(left).every(key => Object.hasOwn(right, key));
export const suffix = (id: string) => Number(id.slice(id.lastIndexOf(':') + 1));
const mapArtifacts = (
  map: Readonly<Record<string, string>>,
  from: Artifacts,
): Record<string, ArtifactRef> =>
  record(
    entries(map).flatMap(([targetPort, sourcePort]) => {
      const ref = own(from, sourcePort);
      return ref ? [[targetPort, ref] as const] : [];
    }),
  );
export const graphOf = (facts: RunFactsProjection, frame: CallFrame) =>
  facts.bundle.graphs[frame.graphDigest]!;
const nodeOf = (facts: RunFactsProjection, activation: NodeActivation) =>
  graphOf(facts, facts.frames[activation.frameInstanceId]!).nodes[activation.nodeId]!;
export function attemptAttribution(attempt: Attempt): AttemptAttribution {
  const envelopeDigest =
    'compiledContext' in attempt ? attempt.compiledContext?.envelopeDigest : undefined;
  return { runner: attempt.runner, ...(envelopeDigest !== undefined ? { envelopeDigest } : {}) };
}

export function activeFrame(facts: RunFactsProjection, id: string): boolean {
  let frame = own(facts.frames, id);
  while (frame) {
    if (frame.status !== 'active') {
      return false;
    }
    if (frame.parentFrameId === null) {
      return true;
    }
    frame = own(facts.frames, frame.parentFrameId);
  }
  return false;
}
export function activeActivation(
  facts: RunFactsProjection,
  activation: NodeActivation | undefined,
): activation is NodeActivation {
  return (
    !!activation &&
    activation.status === 'active' &&
    activeFrame(facts, activation.frameInstanceId) &&
    facts.frames[activation.frameInstanceId]!.currentActivationId === activation.activationId
  );
}
function bind(node: Extract<NodeDef, { kind: 'exec' | 'gate' }>, available: Artifacts): BindResult {
  const bindings: Binding[] = [];
  for (const [port, spec] of entries(node.inputs)) {
    const ref = own(available, spec.fromPort ?? port);
    if (!ref) {
      if (spec.required) {
        return {
          ok: false,
          problem: { code: 'missing_required_input', port: port, message: 'Required input absent' },
        };
      }
      continue;
    }
    if (!validArtifact(ref) || !compatible(ref, spec)) {
      return {
        ok: false,
        problem: { code: 'missing_required_input', port: port, message: 'Input type incompatible' },
      };
    }
    bindings.push({ consumerPort: port, ref });
  }
  for (const binding of bindings) {
    for (const dependencyPort of node.inputs[binding.consumerPort]!.lineageMatch ?? []) {
      const other = bindings.find(binding => binding.consumerPort === dependencyPort);
      if (!other || !binding.ref.parents.some(pointer => samePointer(pointer, other.ref))) {
        return {
          ok: false,
          problem: {
            code: 'lineage_mismatch',
            port: binding.consumerPort,
            message: `Input lineage does not match ${dependencyPort}`,
          },
        };
      }
    }
  }
  return { ok: true, bindings };
}
export function graphInputProblem(graph: GraphDef, inputs: Artifacts): BindingProblem | undefined {
  for (const [port, spec] of entries(graph.inputs)) {
    const ref = own(inputs, port);
    if (!ref ? spec.required !== false : !validArtifact(ref) || !compatible(ref, spec)) {
      return {
        code: 'missing_required_input',
        port: port,
        message: 'Missing or incompatible graph input',
      };
    }
  }
  return undefined;
}
export function projectWaitingReasons(facts: RunFactsProjection): readonly WaitingReason[] {
  return waiting(facts);
}

export function waiting(facts: RunFactsProjection): WaitingReason[] {
  const result: WaitingReason[] = [];
  for (const activation of Object.values(facts.activations)) {
    const base = {
      frameInstanceId: activation.frameInstanceId,
      nodeId: activation.nodeId,
      activationId: activation.activationId,
    };
    const add = (code: WaitingReason['code'], extra: Partial<WaitingReason> = {}) =>
      result.push({ ...base, code, message: code, ...extra });
    const attempt =
      activation.currentAttemptId === undefined
        ? undefined
        : own(facts.attempts, activation.currentAttemptId);
    if (attempt?.status === 'stopping') {
      add('attempt_stopping', { attemptId: attempt.id });
      continue;
    }
    if (facts.status !== 'running' || !activeFrame(facts, activation.frameInstanceId)) {
      continue;
    }
    if (activation.status === 'awaiting_submit') {
      add('awaiting_submit');
      continue;
    }
    if (activation.status !== 'active') {
      continue;
    }
    if (attempt) {
      switch (attempt.status) {
        case 'pending_compile':
          add('awaiting_compile', { attemptId: attempt.id });
          break;
        case 'waiting_write_lock':
          add('awaiting_write_lock', {
            attemptId: attempt.id,
            blockingWriteScope: attempt.writeScope!,
          });
          break;
        case 'running':
          add('attempt_running', { attemptId: attempt.id });
          break;
        case 'failed':
          add('attempt_failed', { attemptId: attempt.id });
          break;
        case 'compile_failed':
          add('compile_failed', { attemptId: attempt.id });
          break;
      }
    } else if (activation.gate?.status === 'open') {
      add('awaiting_decision', { gateInstanceId: activation.gate.gateInstanceId });
    } else {
      const node = nodeOf(facts, activation);
      if (node.kind === 'exec' || node.kind === 'gate') {
        const bindingResult = bind(node, effectiveArtifacts(facts, activation.frameInstanceId));
        if (!bindingResult.ok) {
          add(bindingResult.problem.code, {
            blockingPort: bindingResult.problem.port,
            message: bindingResult.problem.message,
          });
        }
      }
    }
  }
  return result.sort(
    (left, right) =>
      cmp(left.frameInstanceId, right.frameInstanceId) ||
      cmp(left.activationId, right.activationId) ||
      cmp(left.code, right.code),
  );
}

/**
 * A transaction owns only the output batch and the deterministic ID cursor.
 * Every visible state change is reduced immediately from its event; intents
 * reserve their IDs before the associated event records the ID watermark.
 */
export class Transaction {
  facts!: RunFactsProjection;
  readonly events: KernelEvent[] = [];
  readonly intents: ActionIntent[] = [];
  seq: number;
  bindingFailure?: ForkDiagnostic;
  private routeCursor = 0;
  constructor(
    readonly runId: string,
    readonly meta: AdvanceMeta,
    base?: RunFactsProjection,
  ) {
    if (base) {
      this.facts = base;
    }
    this.seq = base?.idSeq ?? 0;
  }
  id(prefix: string) {
    return `${this.runId}:${prefix}:${++this.seq}`;
  }
  get nextEvent() {
    return (this.facts?.eventSeq ?? 0) + 1;
  }
  emit(eventData: EventData) {
    const event = {
      ...eventData,
      eventSeq: this.nextEvent,
      occurredAt: this.meta.now,
      idSeqAfter: this.seq,
    } as KernelEvent;
    this.facts = applyEvents(this.facts ?? null, [event]);
    this.events.push(event);
  }
  result(): AdvanceResult {
    if (this.meta.orchestrationRoutes && this.routeCursor !== this.meta.orchestrationRoutes.length)
      throw new Error('Unused host orchestration route witness');
    return {
      outcome: accepted,
      events: this.events,
      intents: this.intents,
      waitingReasons: waiting(this.facts),
    };
  }
  frame(id: string) {
    return this.facts.frames[id]!;
  }
  activation(id: string) {
    return this.facts.activations[id]!;
  }
  loop(id: string) {
    return this.facts.loopActivations[id]!;
  }
  graph(id: string) {
    return graphOf(this.facts, this.frame(id));
  }
  node(activation: NodeActivation) {
    return nodeOf(this.facts, activation);
  }
  enterFrame(
    graphDigest: string,
    inputs: Artifacts,
    parent: NodeActivation | null,
    extra: Pick<CallFrame, 'loopActivationId' | 'iteration'> = {},
    id = this.id('frame'),
  ) {
    const parentFrame = parent ? this.frame(parent.frameInstanceId) : null;
    const graphPath: readonly GraphPathStep[] = parent
      ? [
          ...parentFrame!.graphPath,
          { nodeId: parent.nodeId, slot: parent.nodeKind === 'call' ? 'call' : 'loop_body' },
        ]
      : [];
    this.emit({
      kind: 'FrameEntered',
      frame: {
        frameInstanceId: id,
        parentFrameId: parentFrame?.frameInstanceId ?? null,
        parentActivationId: parent?.activationId ?? null,
        callSiteId: parent?.nodeId ?? null,
        graphPath,
        graphDigest,
        status: 'active',
        inputBindings: inputs,
        completedNodeOrder: [],
        currentActivationId: null,
        ...extra,
      },
    });
    return id;
  }
  enterNode(frameId: string, nodeId: string) {
    const node = this.graph(frameId).nodes[nodeId]!;
    const activation: NodeActivation = {
      activationId: this.id('activation'),
      frameInstanceId: frameId,
      nodeId,
      nodeKind: node.kind,
      status: node.activationMode === 'explicit' ? 'awaiting_submit' : 'active',
      producedArtifacts: {},
    };
    this.emit({ kind: 'ActivationEntered', activation: activation });
    // Check bindings even at an explicit cut, so a fork cannot defer a bad historical binding.
    if (activation.status === 'awaiting_submit') {
      this.checkNodeInputs(activation, node);
    } else {
      this.startActivation(activation, node);
    }
  }
  failBinding(activation: NodeActivation, problem: BindingProblem) {
    this.bindingFailure = {
      code: 'fork_input_incompatible',
      graphPath: this.frame(activation.frameInstanceId).graphPath,
      nodeId: activation.nodeId,
      port: problem.port,
      message: problem.message,
    };
  }
  checkNodeInputs(activation: NodeActivation, node: NodeDef): boolean {
    const available = effectiveArtifacts(this.facts, activation.frameInstanceId);
    if (node.kind === 'exec' || node.kind === 'gate') {
      const bindingResult = bind(node, available);
      if (!bindingResult.ok) {
        this.failBinding(activation, bindingResult.problem);
        return false;
      }
    } else {
      const graph =
        this.facts.bundle.graphs[node.kind === 'call' ? node.graphDigest : node.bodyGraphDigest]!;
      const inputs = mapArtifacts(node.inputMap, available);
      if (node.kind === 'loop') {
        for (const [port, ref] of entries(
          mapArtifacts(
            record(
              entries(node.carry).flatMap(([port, carrySpec]) =>
                carrySpec.initialFromParentPort === undefined
                  ? []
                  : [[port, carrySpec.initialFromParentPort]],
              ),
            ),
            available,
          ),
        )) {
          Object.defineProperty(inputs, port, {
            value: ref,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
      const problem = graphInputProblem(graph, inputs);
      if (problem) {
        this.failBinding(activation, problem);
        return false;
      }
    }
    return true;
  }
  startActivation(activation: NodeActivation, node: NodeDef) {
    if (!this.checkNodeInputs(activation, node)) {
      return;
    }
    const available = effectiveArtifacts(this.facts, activation.frameInstanceId);
    if (node.kind === 'exec' || node.kind === 'gate') {
      const bindingResult = bind(node, available);
      if (!bindingResult.ok) {
        return;
      }
      if (node.kind === 'exec') {
        this.createAttempt(activation, node, bindingResult.bindings);
      } else {
        const gateInstanceId = this.id('gate');
        const bindingDigest = computeBindingDigest(bindingResult.bindings, node.checklistRef);
        const intent: ActionIntent = {
          id: this.id('intent'),
          kind: 'notify_gate',
          gateInstanceId,
          nodeId: activation.nodeId,
          bindingDigest,
        };
        this.emit({
          kind: 'GateOpened',
          activationId: activation.activationId,
          gate: { gateInstanceId, bindingDigest, bindings: bindingResult.bindings, status: 'open' },
        });
        this.intents.push(intent);
      }
    } else if (node.kind === 'call') {
      const child = this.id('frame');
      this.emit({
        kind: 'ActivationUpdated',
        activationId: activation.activationId,
        status: 'active',
        childFrameInstanceId: child,
      });
      this.enterFrame(
        node.graphDigest,
        mapArtifacts(node.inputMap, available),
        activation,
        {},
        child,
      );
      const expectedEntry = this.graph(child).entryNodeId;
      const entry =
        this.facts.baseline.orchestration === 'langgraph-v1'
          ? this.meta.orchestrationEntries?.[node.graphDigest]
          : expectedEntry;
      if (entry !== expectedEntry) throw new Error('Invalid or missing static child entry witness');
      this.enterNode(child, entry);
    } else {
      this.openLoop(activation, node, available);
    }
  }

  private openLoop(activation: NodeActivation, node: LoopNode, available: Artifacts) {
    const loopActivationId = this.id('loop');
    const carry = mapArtifacts(
      record(
        entries(node.carry).flatMap(([port, carrySpec]) =>
          carrySpec.initialFromParentPort === undefined
            ? []
            : [[port, carrySpec.initialFromParentPort]],
        ),
      ),
      available,
    );
    this.emit({
      kind: 'LoopOpened',
      loop: {
        loopActivationId,
        parentActivationId: activation.activationId,
        frameInstanceId: activation.frameInstanceId,
        nodeId: activation.nodeId,
        status: 'active',
        maxIterations: node.budget.maxIterations,
        startedIterations: 0,
        frozenParentInputs: mapArtifacts(node.inputMap, available),
        currentCarry: {},
        iterations: [],
        candidates: [],
        incumbentIndex: null,
      },
    });
    this.emit({
      kind: 'ActivationUpdated',
      activationId: activation.activationId,
      status: 'active',
      loopActivationId,
    });
    const selection = node.selection;
    if (
      selection.kind === 'best_evaluated' &&
      selection.baselineCandidateParentPort !== undefined &&
      selection.baselineReportParentPort !== undefined
    ) {
      const candidateRef = own(available, selection.baselineCandidateParentPort);
      const reportRef = own(available, selection.baselineReportParentPort);
      const error =
        candidateRef && reportRef
          ? this.evalPair(selection, candidateRef, reportRef)
          : 'eval_candidate_mismatch';
      if (error) {
        this.terminate('failed', error);
        return;
      }
      this.recordCandidate(loopActivationId, 0, null, candidateRef!, reportRef!, selection);
    }
    this.startIteration(loopActivationId, node, carry);
  }

  createAttempt(activation: NodeActivation, node: ExecStepNode, bindings: readonly Binding[]) {
    const id = this.id('attempt');
    const bindingDigest = computeBindingDigest(bindings);
    const attempt: Extract<Attempt, { status: 'pending_compile' }> = {
      id,
      createdSeq: this.nextEvent,
      runId: this.runId,
      frameInstanceId: activation.frameInstanceId,
      activationId: activation.activationId,
      nodeId: activation.nodeId,
      runner: node.runner,
      ...(node.writeScope !== undefined ? { writeScope: node.writeScope } : {}),
      bindings,
      bindingDigest,
      status: 'pending_compile',
    };
    const intent: ActionIntent = {
      id: this.id('intent'),
      kind: 'compile',
      attemptId: id,
      runner: node.runner,
      config: node.config,
      bindings,
      bindingDigest,
    };
    this.emit({ kind: 'AttemptCreated', attempt });
    this.emit({
      kind: 'ActivationUpdated',
      activationId: activation.activationId,
      status: 'active',
      currentAttemptId: id,
    });
    this.intents.push(intent);
  }
  startAttempt(attempt: Attempt, envelope: CompiledEnvelope) {
    const intent: ActionIntent = {
      id: this.id('intent'),
      kind: 'start',
      attemptId: attempt.id,
      envelope: envelope,
    };
    this.emit({
      kind: 'AttemptTransitioned',
      attemptId: attempt.id,
      nextStatus: 'running',
      ...(attempt.status === 'pending_compile' ? { compiledContext: envelope } : {}),
    });
    this.intents.push(intent);
  }
  /** The single phase-2 arbitration point; phase 1 never grants a scoped lock. */
  grantLocks() {
    if (this.facts.status !== 'running') {
      return;
    }
    const eligibleAttempts = Object.values(this.facts.attempts).filter(
      (attempt): attempt is Extract<Attempt, { status: 'waiting_write_lock' }> =>
        attempt.status === 'waiting_write_lock' &&
        attempt.writeScope !== undefined &&
        activeActivation(this.facts, own(this.facts.activations, attempt.activationId)) &&
        this.activation(attempt.activationId).currentAttemptId === attempt.id,
    );
    for (const scope of [...new Set(eligibleAttempts.map(attempt => attempt.writeScope!))].sort()) {
      if (own(this.facts.writeLocks, scope) !== undefined) {
        continue;
      }
      const attempt = eligibleAttempts
        .filter(attempt => attempt.writeScope === scope)
        .sort((left, right) => left.createdSeq - right.createdSeq)[0]!;
      this.startAttempt(attempt, attempt.compiledContext);
    }
  }
  complete(activation: NodeActivation, outcome: string, outputs: Artifacts) {
    const graph = this.graph(activation.frameInstanceId);
    // For host-orchestrated runs this is validation, not a second route decision.
    if (
      this.facts.baseline.orchestration === 'langgraph-v1' &&
      !this.meta.orchestrationRoutes &&
      Object.values(this.facts.bundle.graphs[this.facts.bundle.entry]!.nodes).some(
        node => node.kind === 'call' || node.kind === 'loop',
      )
    )
      throw new Error('Static Call requires frame-scoped host orchestration routes');
    let witnessed = this.meta.orchestrationEdgeId;
    if (this.facts.baseline.orchestration === 'langgraph-v1' && this.meta.orchestrationRoutes) {
      const route = this.meta.orchestrationRoutes[this.routeCursor++];
      if (
        route?.frameInstanceId !== activation.frameInstanceId ||
        route.activationId !== activation.activationId
      )
        throw new Error('Invalid or missing host orchestration frame witness');
      witnessed = route.edgeId;
    }
    const edge =
      this.facts.baseline.orchestration === 'langgraph-v1'
        ? graph.edges.find(edge => edge.id === witnessed)
        : graph.edges.find(edge => edge.from === activation.nodeId && edge.outcome === outcome);
    if (!edge || edge.from !== activation.nodeId || edge.outcome !== outcome) {
      throw new Error('Invalid or missing host orchestration edge');
    }
    this.emit({
      kind: 'ActivationUpdated',
      activationId: activation.activationId,
      status: 'completed',
      outcome,
      routedEdgeId: edge.id,
      routedTarget: edge.to,
      producedArtifacts: outputs,
    });
    if (
      !Object.values(this.facts.attempts).some(
        attempt => attempt.status === 'running' || attempt.status === 'stopping',
      )
    ) {
      this.recordCheckpoint(activation, outcome, edge);
    }
    this.advanceFromTarget(activation.frameInstanceId, edge.to);
  }
  private recordCheckpoint(activation: NodeActivation, outcome: string, edge: EdgeDef) {
    const chain: CallFrame[] = [];
    for (
      let frame: CallFrame | undefined = this.frame(activation.frameInstanceId);
      frame;
      frame = frame.parentFrameId === null ? undefined : this.frame(frame.parentFrameId)
    ) {
      chain.unshift(frame);
    }
    this.emit({
      kind: 'CheckpointRecorded',
      checkpoint: {
        checkpointId: this.id('checkpoint'),
        checkpointVersion: 'wf.ckpt/v2',
        kind: 'stage_completed',
        sourceRunId: this.runId,
        sourceEventSeq: this.nextEvent,
        sourceBundleDigest: this.facts.bundle.bundleDigest,
        frameChain: chain.map(frame => ({
          frameInstanceId: frame.frameInstanceId,
          graphPath: frame.graphPath,
          graphDigest: frame.graphDigest,
          callSiteId: frame.callSiteId,
          ...(frame.loopActivationId !== undefined
            ? { loopActivationId: frame.loopActivationId }
            : {}),
          ...(frame.iteration !== undefined ? { iteration: frame.iteration } : {}),
        })),
        targetFrameId: activation.frameInstanceId,
        completedNodeId: activation.nodeId,
        completedActivationId: activation.activationId,
        completedOutcome: outcome,
        routedEdgeId: edge.id,
        nextTarget: edge.to,
        resumable: !(
          activation.frameInstanceId === this.facts.rootFrameId && edge.to.kind === 'graph_outcome'
        ),
        effectiveArtifactsSummary: record(
          entries(effectiveArtifacts(this.facts, activation.frameInstanceId)).map(([port, ref]) => [
            port,
            { id: ref.id, version: ref.version, digest: ref.digest },
          ]),
        ),
      },
    });
  }

  /** Shared continuation for normal routing and a restored checkpoint. */
  advanceFromTarget(frameId: string, target: EdgeTarget) {
    if (target.kind === 'node') {
      this.enterNode(frameId, target.nodeId);
      return;
    }
    const resolved = resolveGraphOutputs(this.facts, frameId, target.outcome);
    if (!resolved.ok) {
      const frame = this.frame(frameId);
      this.bindingFailure = {
        code: 'fork_input_incompatible',
        graphPath: frame.graphPath,
        ...(frame.completedNodeOrder.length
          ? { nodeId: this.activation(frame.completedNodeOrder.at(-1)!).nodeId }
          : {}),
        ...(resolved.port !== undefined ? { port: resolved.port } : {}),
        message: resolved.message,
      };
      this.terminate('failed', resolved.code, resolved.message);
      return;
    }
    const frame = this.frame(frameId);
    if (frame.parentActivationId !== null) {
      const parent = this.node(this.activation(frame.parentActivationId));
      if (parent.kind === 'loop' && parent.selection.kind === 'best_evaluated') {
        const selection = parent.selection;
        const error = this.evalPair(
          selection,
          resolved.outputs[selection.candidateBodyPort]!,
          resolved.outputs[selection.reportBodyPort]!,
        );
        if (error) {
          this.terminate('failed', error);
          return;
        }
      }
    }
    this.emit({
      kind: 'FrameClosed',
      frameInstanceId: frameId,
      status: 'exited',
      exitedOutcome: target.outcome,
    });
    if (frame.parentActivationId === null) {
      this.emit({ kind: 'RunTerminated', status: 'completed', completedOutcome: target.outcome });
      return;
    }
    const activation = this.activation(frame.parentActivationId);
    const node = this.node(activation);
    if (node.kind === 'call') {
      this.complete(
        activation,
        target.outcome,
        mapArtifacts(node.outputMaps[target.outcome]!, resolved.outputs),
      );
    } else if (node.kind === 'loop') {
      this.finishIteration(frame, node, target.outcome, resolved.outputs);
    }
  }
  startIteration(loopId: string, node: LoopNode, carry: Artifacts) {
    const loop = this.loop(loopId);
    const iteration = loop.startedIterations + 1;
    const frameInstanceId = this.id('frame');
    const inputs = { ...loop.frozenParentInputs, ...carry };
    const selection = node.selection;
    if (selection.kind === 'best_evaluated' && loop.incumbentIndex !== null) {
      const candidateRecord = loop.candidates[loop.incumbentIndex]!;
      if (selection.injectIncumbentCandidatePort !== undefined) {
        Object.defineProperty(inputs, selection.injectIncumbentCandidatePort, {
          value: candidateRecord.candidateRef,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      if (selection.injectIncumbentReportPort !== undefined) {
        Object.defineProperty(inputs, selection.injectIncumbentReportPort, {
          value: candidateRecord.reportRef,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    this.emit({
      kind: 'LoopIterationStarted',
      loopActivationId: loopId,
      iteration: { iteration, frameInstanceId, status: 'running', entryCarry: carry },
      nextCarry: carry,
    });
    this.enterFrame(
      node.bodyGraphDigest,
      inputs,
      this.activation(loop.parentActivationId),
      { loopActivationId: loopId, iteration },
      frameInstanceId,
    );
    const expectedEntry = this.graph(frameInstanceId).entryNodeId;
    const entry =
      this.facts.baseline.orchestration === 'langgraph-v1'
        ? this.meta.orchestrationEntries?.[node.bodyGraphDigest]
        : expectedEntry;
    if (entry !== expectedEntry) throw new Error('Invalid or missing Loop body entry witness');
    this.enterNode(frameInstanceId, entry);
  }
  evalPair(
    selection: BestEvaluatedSelection,
    candidateRef: ArtifactRef,
    reportRef: ArtifactRef,
  ): string | undefined {
    if (!validArtifact(reportRef) || reportRef.kind !== 'eval-report') {
      return 'eval_candidate_mismatch';
    }
    const report = reportRef.evalReport!;
    if (report.evalSpecDigest !== selection.evalSpecDigest) {
      return 'eval_spec_mismatch';
    }
    if (!samePointer(report.candidatePointer, candidateRef)) {
      return 'eval_candidate_mismatch';
    }
    const generator = this.attribution(candidateRef.producerAttemptId);
    if (generator && generator.envelopeDigest !== report.generatorEnvelopeDigest) {
      return 'eval_attribution_mismatch';
    }
    const evaluator = this.attribution(reportRef.producerAttemptId);
    if (
      evaluator &&
      (evaluator.envelopeDigest !== report.evaluator.envelopeDigest ||
        evaluator.runner.id !== report.evaluator.id ||
        evaluator.runner.version !== report.evaluator.version)
    ) {
      return 'eval_attribution_mismatch';
    }
    return undefined;
  }
  attribution(attemptId: string | null): AttemptAttribution | undefined {
    if (attemptId === null) {
      return undefined;
    }
    const current = own(this.facts.attempts, attemptId);
    if (current) {
      return attemptAttribution(current);
    }
    return own(this.facts.inheritedAttemptAttributions ?? {}, attemptId);
  }
  recordCandidate(
    loopId: string,
    iteration: number,
    frameId: string | null,
    candidateRef: ArtifactRef,
    reportRef: ArtifactRef,
    selection: BestEvaluatedSelection,
  ) {
    const loop = this.loop(loopId);
    const reportPayload = reportRef.evalReport!;
    const { score, eligible, nextIncumbentIndex } = projectLoopScore(
      selection,
      loop,
      reportPayload,
    );
    const candidate: LoopCandidateRecord = {
      iteration,
      iterationFrameId: frameId,
      candidateRef: candidateRef,
      reportRef: reportRef,
      hardGatePassed: reportPayload.hardGatePassed,
      eligibleForIncumbent: eligible,
      ...(score !== undefined ? { objectiveScore: score } : {}),
      recordedSourceRunId: this.runId,
      recordedEventSeq: this.nextEvent,
    };
    this.emit({
      kind: 'LoopCandidateRecorded',
      loopActivationId: loopId,
      candidate,
      nextIncumbentIndex,
    });
  }
  closeLoop(
    loop: LoopActivation,
    node: LoopNode,
    reason: 'early_stop' | 'target_met' | 'budget_exhausted',
    bodyOutcome?: string,
    outputs: Artifacts = {},
  ) {
    let outcome: string;
    let published: Artifacts = {};
    const selection = node.selection;
    if (selection.kind === 'best_evaluated') {
      const incumbent =
        loop.incumbentIndex === null ? undefined : loop.candidates[loop.incumbentIndex];
      outcome =
        reason === 'target_met'
          ? 'target_met'
          : incumbent
            ? 'completed_with_incumbent'
            : 'no_valid_candidate';
      if (incumbent) {
        published = record([
          [selection.bestCandidateParentPort, incumbent.candidateRef],
          [selection.bestReportParentPort, incumbent.reportRef],
        ]);
      }
    } else {
      outcome =
        reason === 'early_stop'
          ? bodyOutcome!
          : bodyOutcome === undefined
            ? 'aborted_exhausted'
            : 'budget_exhausted';
      if (outcome !== 'aborted_exhausted') {
        published = mapArtifacts(selection.outputMaps[outcome]!, outputs);
      }
    }
    this.emit({
      kind: 'LoopClosed',
      loopActivationId: loop.loopActivationId,
      status: 'completed',
      stopReason: reason,
      outcome,
    });
    this.complete(this.activation(loop.parentActivationId), outcome, published);
  }
  finishIteration(frame: CallFrame, node: LoopNode, outcome: string, outputs: Artifacts) {
    const id = frame.loopActivationId!;
    const selection = node.selection;
    let stop: 'target_met' | 'early_stop' | 'budget_exhausted' | undefined;
    if (selection.kind === 'best_evaluated') {
      const candidateRef = outputs[selection.candidateBodyPort]!;
      const reportRef = outputs[selection.reportBodyPort]!;
      this.recordCandidate(
        id,
        frame.iteration!,
        frame.frameInstanceId,
        candidateRef,
        reportRef,
        selection,
      );
      const loop = this.loop(id);
      const score =
        loop.incumbentIndex === null
          ? undefined
          : loop.candidates[loop.incumbentIndex]!.objectiveScore;
      if (
        reportRef.evalReport!.hardGatePassed &&
        score !== undefined &&
        selection.targetThreshold !== undefined &&
        (selection.direction === 'maximize'
          ? score >= selection.targetThreshold
          : score <= selection.targetThreshold)
      ) {
        stop = 'target_met';
      }
    }
    const loop = this.loop(id);
    if (!stop && node.stopOutcomes.includes(outcome)) {
      stop = 'early_stop';
    }
    if (!stop && loop.startedIterations >= loop.maxIterations) {
      stop = 'budget_exhausted';
    }
    if (this.facts.baseline.orchestration === 'langgraph-v1') {
      if (selection.kind !== 'best_evaluated') throw new Error('Unsupported host Loop selection');
      const witness = this.meta.orchestrationLoop;
      if (
        !witness ||
        witness.frameInstanceId !== frame.frameInstanceId ||
        witness.loopActivationId !== id ||
        witness.iteration !== frame.iteration ||
        witness.nextIncumbentIndex !== loop.incumbentIndex ||
        witness.candidateDigest !== outputs[selection.candidateBodyPort]?.digest ||
        witness.reportDigest !== outputs[selection.reportBodyPort]?.digest ||
        witness.action !== (stop ?? 'continue')
      ) {
        throw new Error('Invalid or missing host Loop control witness');
      }
      stop = witness.action === 'continue' ? undefined : witness.action;
    }
    this.emit({
      kind: 'LoopIterationClosed',
      loopActivationId: id,
      iteration: frame.iteration!,
      status: 'completed',
      bodyOutcome: outcome,
      endReason: stop ?? 'continue',
    });
    if (stop) {
      this.closeLoop(this.loop(id), node, stop, outcome, outputs);
      return;
    }
    const carry = record(
      entries(node.carry).flatMap(([port, carrySpec]) => {
        const sourcePort = carryPort(carrySpec.fromBodyOutputPort, outcome);
        return sourcePort !== undefined && own(outputs, sourcePort)
          ? [[port, outputs[sourcePort]!] as const]
          : [];
      }),
    );
    this.startIteration(id, node, carry);
  }
  /** Descendants are sealed newest-first. A stopping writer keeps its lock. */
  closeFrames(targetId?: string, targetLoop?: string, reason = 'cancelled') {
    const within = (frame: CallFrame): boolean => {
      if (targetId === undefined) {
        return true;
      }
      for (
        let ancestorFrame: CallFrame | undefined = frame;
        ancestorFrame;
        ancestorFrame =
          ancestorFrame.parentFrameId === null
            ? undefined
            : own(this.facts.frames, ancestorFrame.parentFrameId)
      ) {
        if (ancestorFrame.frameInstanceId === targetId) {
          return true;
        }
      }
      return false;
    };
    const frames = Object.values(this.facts.frames)
      .filter(frame => frame.status === 'active' && within(frame))
      .sort((left, right) => suffix(right.frameInstanceId) - suffix(left.frameInstanceId));
    for (const frame of frames) {
      const activation =
        frame.currentActivationId === null ? undefined : this.activation(frame.currentActivationId);
      if (activation) {
        this.cancelActivationWork(activation, targetLoop, reason);
      }
      this.emit({ kind: 'FrameClosed', frameInstanceId: frame.frameInstanceId, status: 'aborted' });
      if (activation) {
        this.emit({
          kind: 'ActivationUpdated',
          activationId: activation.activationId,
          status: 'cancelled',
        });
      }
    }
  }
  private cancelActivationWork(
    activation: NodeActivation,
    targetLoop: string | undefined,
    reason: string,
  ) {
    if (activation.gate?.status === 'open') {
      this.emit({
        kind: 'GateClosed',
        gateInstanceId: activation.gate.gateInstanceId,
        status: 'cancelled',
      });
    }
    const attempt =
      activation.currentAttemptId === undefined
        ? undefined
        : own(this.facts.attempts, activation.currentAttemptId);
    if (attempt?.status === 'pending_compile' || attempt?.status === 'waiting_write_lock') {
      this.emit({
        kind: 'AttemptTransitioned',
        attemptId: attempt.id,
        nextStatus: 'cancelled',
        cancelReason: reason,
      });
    } else if (attempt?.status === 'running') {
      const intent: ActionIntent = {
        id: this.id('intent'),
        kind: 'stop',
        attemptId: attempt.id,
        reason,
      };
      this.emit({
        kind: 'AttemptTransitioned',
        attemptId: attempt.id,
        nextStatus: 'stopping',
        stopReason: reason,
      });
      this.intents.push(intent);
    }
    if (activation.loopActivationId !== undefined && activation.loopActivationId !== targetLoop) {
      const loop = this.loop(activation.loopActivationId);
      if (loop.status === 'active') {
        for (const iterationRecord of loop.iterations.filter(
          iterationRecord => iterationRecord.status === 'running',
        )) {
          this.emit({
            kind: 'LoopIterationClosed',
            loopActivationId: loop.loopActivationId,
            iteration: iterationRecord.iteration,
            status: 'aborted',
            endReason: 'aborted_by_control',
          });
        }
        this.emit({
          kind: 'LoopClosed',
          loopActivationId: loop.loopActivationId,
          status: 'cancelled',
          stopReason: 'cancelled',
        });
      }
    }
  }

  terminate(status: 'failed' | 'cancelled', code: string, message = code) {
    this.closeFrames(undefined, undefined, code);
    this.emit({ kind: 'RunTerminated', status, code, message });
  }
}
