import { computeCanonicalDigest, isPlainObject, normalizeJsonValue } from './digest.js';
import { applyEvents } from './reducer.js';
import {
  accepted,
  activeFrame,
  attemptAttribution,
  equalDigest,
  graphInputProblem,
  graphOf,
  suffix,
  Transaction,
} from './transaction.js';
import type {
  AdvanceMeta,
  CallFrame,
  ForkDiagnostic,
  ForkRestoredSnapshot,
  ForkResult,
  FrozenPrefixRecord,
  GraphDef,
  GraphPathStep,
  InitForkInput,
  KernelEvent,
  LoopActivation,
  NodeActivation,
  RunBaselineSnapshot,
  RunCheckpoint,
  RunFactsProjection,
  WorkflowBundle,
} from './types.js';
import { entries, nonempty, own, record, semanticDigest } from './utils.js';
import { validateBundle } from './validator.js';

function graphAt(
  bundle: WorkflowBundle,
  path: readonly GraphPathStep[],
): { digest: string; graph: GraphDef } | undefined {
  let digest = bundle.entry;
  for (const part of path) {
    const graph = own(bundle.graphs, digest);
    const node = graph && own(graph.nodes, part.nodeId);
    if (part.slot === 'call' && node?.kind === 'call') {
      digest = node.graphDigest;
    } else if (part.slot === 'loop_body' && node?.kind === 'loop') {
      digest = node.bodyGraphDigest;
    } else {
      return undefined;
    }
  }
  const graph = own(bundle.graphs, digest);
  return graph ? { digest, graph } : undefined;
}
function frozenPrefixes(facts: RunFactsProjection): FrozenPrefixRecord[] {
  const prefixes = [...facts.inheritedFrozenPrefixes];
  for (const frame of Object.values(facts.frames).sort(
    (left, right) => suffix(left.frameInstanceId) - suffix(right.frameInstanceId),
  )) {
    const graph = graphOf(facts, frame);
    const executedActivations = Object.values(facts.activations)
      .filter(
        activation =>
          activation.frameInstanceId === frame.frameInstanceId &&
          (activation.status === 'active' ||
            activation.status === 'completed' ||
            (activation.status === 'cancelled' &&
              (activation.currentAttemptId !== undefined ||
                activation.gate !== undefined ||
                activation.childFrameInstanceId !== undefined ||
                activation.loopActivationId !== undefined))),
      )
      .sort((left, right) => suffix(left.activationId) - suffix(right.activationId));
    const executedNodes = record(
      executedActivations.map(activation => [
        activation.nodeId,
        {
          kind: activation.nodeKind,
          semanticDigest: semanticDigest(graph.nodes[activation.nodeId]!),
        },
      ]),
    );
    const traversedEdges = executedActivations.flatMap(activation =>
      activation.routedEdgeId !== undefined
        ? [graph.edges.find(edge => edge.id === activation.routedEdgeId)!]
        : [],
    );
    prefixes.push({
      graphPath: frame.graphPath,
      entryNodeId: graph.entryNodeId,
      executedNodes,
      traversedEdges,
    });
  }
  // Merge records by stable graphPath; all prior records are immutable constraints.
  const merged = new Map<string, FrozenPrefixRecord>();
  for (const prefix of prefixes) {
    const key = computeCanonicalDigest(prefix.graphPath);
    const previousPrefix = merged.get(key);
    merged.set(
      key,
      previousPrefix
        ? {
            ...prefix,
            executedNodes: { ...previousPrefix.executedNodes, ...prefix.executedNodes },
            traversedEdges: [
              ...new Map(
                [...previousPrefix.traversedEdges, ...prefix.traversedEdges].map(edge => [
                  edge.id,
                  edge,
                ]),
              ).values(),
            ],
          }
        : prefix,
    );
  }
  return [...merged.values()];
}
const forkReject = (diagnostics: readonly ForkDiagnostic[]): ForkResult => ({
  outcome: { accepted: false, code: diagnostics[0]!.code, message: diagnostics[0]!.message },
  diagnostics,
  events: [],
  intents: [],
  waitingReasons: [],
});
const rejectForkCode = (code: string, message = code): ForkResult =>
  forkReject([{ code, message }]);

export function initFork(input: InitForkInput, meta: AdvanceMeta): ForkResult {
  if (!isPlainObject(input)) {
    return forkReject([{ code: 'invalid_source_events', message: 'Invalid fork input' }]);
  }
  let draftBundle: InitForkInput['draftBundle'];
  let requestedRunMode: unknown;
  try {
    draftBundle = input.draftBundle;
  } catch {
    return rejectForkCode('invalid_source_events');
  }
  try {
    requestedRunMode = input.runMode;
  } catch {
    return rejectForkCode('invalid_fork_run_mode', 'Cannot read fork run mode');
  }
  const targetRunMode = requestedRunMode === undefined ? 'debug' : requestedRunMode;
  if (targetRunMode !== 'debug' && targetRunMode !== 'production') {
    return rejectForkCode('invalid_fork_run_mode', 'Fork run mode must be debug or production');
  }
  const validation = validateBundle(draftBundle);
  if (!validation.valid) {
    return forkReject(
      validation.diagnostics.map(diagnostic => ({
        code: diagnostic.code,
        message: diagnostic.message,
        ...(diagnostic.nodeId !== undefined ? { nodeId: diagnostic.nodeId } : {}),
        ...(diagnostic.port !== undefined ? { port: diagnostic.port } : {}),
      })),
    );
  }
  try {
    input = normalizeJsonValue(input);
  } catch {
    return rejectForkCode('invalid_source_events');
  }
  if (
    !nonempty(input.newRunId) ||
    typeof meta?.now !== 'string' ||
    !Array.isArray(input.sourceEvents)
  ) {
    return rejectForkCode('invalid_fork_run_id');
  }
  const firstKind = input.sourceEvents[0]?.kind;
  const witness = meta.orchestrationFork;
  const stamped = [
    'RunInitializedLangGraphV1',
    'RunInitializedLangGraphBridgeV1',
    'RunInitializedLangGraphCallV1',
    'RunInitializedLangGraphLoopV1',
    'RunInitializedLangGraphForkV1',
    'RunInitializedLangGraphAttributedLoopV1',
    'RunInitializedLangGraphScoredForkV1',
  ].includes(firstKind ?? '');
  const flatBundle = (bundle: WorkflowBundle) =>
    Object.keys(bundle.graphs).length === 1 &&
    Object.values(bundle.graphs[bundle.entry]!.nodes).every(
      node => node.kind === 'exec' || node.kind === 'gate',
    );
  if (
    (stamped &&
      (!witness ||
        firstKind !==
          (witness.scoredLoop
            ? 'RunInitializedLangGraphAttributedLoopV1'
            : 'RunInitializedLangGraphV1'))) ||
    (!stamped && witness !== undefined)
  ) {
    return rejectForkCode(
      'unsupported_langgraph_orchestration',
      'Only witnessed flat LangGraph source history is supported',
    );
  }
  const sourceResult = replayCheckpoint(
    input,
    witness?.scoredLoop
      ? 'RunInitializedLangGraphAttributedLoopV1'
      : witness
        ? 'RunInitializedLangGraphV1'
        : 'RunInitialized',
  );
  if (!sourceResult.ok) {
    return sourceResult.result;
  }
  const { source, checkpoint } = sourceResult;
  if (
    witness &&
    (source.baseline.orchestration !== 'langgraph-v1' ||
      (!witness.scoredLoop && (!flatBundle(source.bundle) || !flatBundle(input.draftBundle))) ||
      (witness.scoredLoop &&
        (checkpoint.nextTarget.kind !== 'node' ||
          Object.keys(source.loopActivations).length !== 0 ||
          source.bundle.graphs[source.bundle.entry]?.nodes[checkpoint.nextTarget.nodeId]?.kind !==
            'loop' ||
          input.draftBundle.graphs[input.draftBundle.entry]?.nodes[checkpoint.nextTarget.nodeId]
            ?.kind !== 'loop')) ||
      checkpoint.targetFrameId !== source.rootFrameId ||
      checkpoint.nextTarget.kind !== 'node' ||
      witness.sourceRunId !== source.runId ||
      witness.sourceCheckpointId !== checkpoint.checkpointId ||
      witness.sourceEventSeq !== checkpoint.sourceEventSeq ||
      witness.sourceBundleDigest !== source.bundle.bundleDigest ||
      witness.draftBundleDigest !== input.draftBundle.bundleDigest ||
      witness.routedEdgeId !== checkpoint.routedEdgeId ||
      !equalDigest(witness.nextTarget, checkpoint.nextTarget))
  )
    return rejectForkCode(
      'fork_witness_mismatch',
      'Native fork witness does not match the quiet source checkpoint',
    );
  if (source.baseline.runMode === 'debug' && targetRunMode === 'production') {
    return rejectForkCode('fork_mode_escalation', 'Cannot fork a debug run into production');
  }
  const sourceOrigin = source.baseline.forkOrigin;
  const ancestors = [
    ...new Set([
      ...(sourceOrigin?.ancestorRunIds ?? []),
      ...(sourceOrigin ? [sourceOrigin.sourceRunId] : []),
      source.runId,
    ]),
  ];
  if (ancestors.includes(input.newRunId)) {
    return rejectForkCode(
      'invalid_fork_run_id',
      'Fork requires a run ID distinct from its ancestors',
    );
  }
  if (!matchesCheckpoint(source, checkpoint)) {
    return rejectForkCode('invalid_checkpoint', 'Checkpoint does not match completed activation');
  }
  const frozen = frozenPrefixes(source);
  const prefixFailure = validateFrozenPrefixes(input.draftBundle, frozen);
  if (prefixFailure) {
    return prefixFailure;
  }
  const tx = new Transaction(input.newRunId, meta);
  const activeFrames = Object.values(source.frames)
    .filter(frame => frame.status === 'active')
    .sort((left, right) => suffix(left.frameInstanceId) - suffix(right.frameInstanceId));
  const inputFailure = validateRestoredFrameInputs(input.draftBundle, activeFrames);
  if (inputFailure) {
    return inputFailure;
  }
  const { restored, frameIds } = restoreSnapshot(
    tx,
    source,
    input.draftBundle,
    activeFrames,
    frozen,
  );
  const baseline: RunBaselineSnapshot = {
    ...source.baseline,
    runMode: targetRunMode,
    runId: input.newRunId,
    bundleDigest: input.draftBundle.bundleDigest,
    forkOrigin: {
      sourceRunId: source.runId,
      ancestorRunIds: ancestors,
      sourceCheckpointId: checkpoint.checkpointId,
      sourceEventSeq: checkpoint.sourceEventSeq,
      sourceBundleDigest: source.bundle.bundleDigest,
      ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}),
    },
  };
  tx.emit({
    kind: witness?.scoredLoop
      ? 'RunInitializedLangGraphScoredForkV1'
      : witness
        ? 'RunInitializedLangGraphForkV1'
        : 'RunInitialized',
    runId: input.newRunId,
    bundle: input.draftBundle,
    baseline,
    rootFrameId: frameIds[source.rootFrameId]!,
    forkRestored: restored,
  });
  tx.advanceFromTarget(
    frameIds[checkpoint.targetFrameId]!,
    witness ? witness.nextTarget : checkpoint.nextTarget,
  );
  if (tx.bindingFailure) {
    return forkReject([tx.bindingFailure]);
  }
  tx.grantLocks();
  const { events: nextEvents, intents, waitingReasons } = tx.result();
  return { outcome: accepted, events: nextEvents, intents, waitingReasons };
}
function validateFrozenPrefixes(
  draftBundle: WorkflowBundle,
  frozen: readonly FrozenPrefixRecord[],
): ForkResult | undefined {
  for (const prefix of frozen) {
    const graph = graphAt(draftBundle, prefix.graphPath)?.graph;
    const incompatible = (nodeId: string) =>
      forkReject([
        {
          code: 'fork_prefix_incompatible',
          graphPath: prefix.graphPath,
          nodeId,
          message: 'Draft changes executed prefix',
        },
      ]);
    if (!graph || graph.entryNodeId !== prefix.entryNodeId) {
      return incompatible(prefix.entryNodeId);
    }
    for (const [id, executedNode] of entries(prefix.executedNodes)) {
      const draft = own(graph.nodes, id);
      if (
        !draft ||
        draft.kind !== executedNode.kind ||
        semanticDigest(draft) !== executedNode.semanticDigest
      ) {
        return incompatible(id);
      }
    }
    for (const edge of prefix.traversedEdges) {
      if (
        !graph.edges.some(draftEdge => draftEdge.id === edge.id && equalDigest(draftEdge, edge))
      ) {
        return incompatible(edge.from);
      }
    }
  }

  return undefined;
}

function validateRestoredFrameInputs(
  draftBundle: WorkflowBundle,
  activeFrames: readonly CallFrame[],
): ForkResult | undefined {
  for (const frame of activeFrames) {
    const draft = graphAt(draftBundle, frame.graphPath)!;
    const problem = graphInputProblem(draft.graph, frame.inputBindings);
    if (problem) {
      return forkReject([
        {
          code: 'fork_input_incompatible',
          graphPath: frame.graphPath,
          nodeId: draft.graph.entryNodeId,
          port: problem.port,
          message: problem.message,
        },
      ]);
    }
  }

  return undefined;
}

function restoreSnapshot(
  tx: Transaction,
  source: RunFactsProjection,
  draftBundle: WorkflowBundle,
  activeFrames: readonly CallFrame[],
  frozen: FrozenPrefixRecord[],
) {
  const activeFrameIds = new Set(activeFrames.map(frame => frame.frameInstanceId));
  const restoredActivations = Object.values(source.activations)
    .filter(
      activation =>
        activeFrameIds.has(activation.frameInstanceId) &&
        (activation.status === 'completed' ||
          activation.status === 'active' ||
          activation.status === 'awaiting_submit'),
    )
    .sort((left, right) => suffix(left.activationId) - suffix(right.activationId));
  const loops = Object.values(source.loopActivations)
    .filter(loop => loop.status === 'active' && activeFrameIds.has(loop.frameInstanceId))
    .sort((left, right) => suffix(left.loopActivationId) - suffix(right.loopActivationId));
  // Reserve IDs in separate, stable groups before remapping any relationships.
  const frameIds = record(activeFrames.map(frame => [frame.frameInstanceId, tx.id('frame')]));
  const activationIds = record(
    restoredActivations.map(activation => [activation.activationId, tx.id('activation')]),
  );
  const loopIds = record(loops.map(loop => [loop.loopActivationId, tx.id('loop')]));
  const frames = restoreFrames(activeFrames, draftBundle, frameIds, activationIds, loopIds);
  const activations = restoreActivations(tx, restoredActivations, frameIds, activationIds, loopIds);
  const loopActivations = restoreLoops(loops, frameIds, activationIds, loopIds);
  // Historical attribution is inherited, not restored as live attempts.
  const inheritedAttemptAttributions = {
    ...source.inheritedAttemptAttributions,
    ...record(entries(source.attempts).map(([id, attempt]) => [id, attemptAttribution(attempt)])),
  };
  const restored: ForkRestoredSnapshot = {
    frames,
    activations,
    loopActivations,
    inheritedFrozenPrefixes: frozen,
    inheritedAttemptAttributions,
  };

  return { restored, frameIds };
}

function restoreFrames(
  activeFrames: readonly CallFrame[],
  draftBundle: WorkflowBundle,
  frameIds: Readonly<Record<string, string>>,
  activationIds: Readonly<Record<string, string>>,
  loopIds: Readonly<Record<string, string>>,
) {
  return record(
    activeFrames.map(sourceFrame => {
      const { loopActivationId, ...rest } = sourceFrame;
      const restoredFrame: CallFrame = {
        ...rest,
        frameInstanceId: frameIds[sourceFrame.frameInstanceId]!,
        parentFrameId:
          sourceFrame.parentFrameId === null ? null : frameIds[sourceFrame.parentFrameId]!,
        parentActivationId:
          sourceFrame.parentActivationId === null
            ? null
            : activationIds[sourceFrame.parentActivationId]!,
        graphDigest: graphAt(draftBundle, sourceFrame.graphPath)!.digest,
        completedNodeOrder: sourceFrame.completedNodeOrder.map(id => activationIds[id]!),
        currentActivationId:
          sourceFrame.currentActivationId === null
            ? null
            : activationIds[sourceFrame.currentActivationId]!,
        ...(loopActivationId !== undefined ? { loopActivationId: loopIds[loopActivationId]! } : {}),
      };
      return [restoredFrame.frameInstanceId, restoredFrame];
    }),
  );
}

function restoreActivations(
  tx: Transaction,
  restoredActivations: readonly NodeActivation[],
  frameIds: Readonly<Record<string, string>>,
  activationIds: Readonly<Record<string, string>>,
  loopIds: Readonly<Record<string, string>>,
) {
  return record(
    restoredActivations.map(sourceActivation => {
      const { currentAttemptId, childFrameInstanceId, loopActivationId, gate, ...rest } =
        sourceActivation;
      let restoredGate = gate;
      if (gate) {
        const gateInstanceId = tx.id('gate');
        if (gate.decision) {
          const { decisionId, decidedAt, payloadDigest: _, ...payload } = gate.decision;
          const remappedPayload = { ...payload, gateInstanceId };
          restoredGate = {
            ...gate,
            gateInstanceId,
            decision: {
              ...remappedPayload,
              decisionId,
              decidedAt,
              payloadDigest: computeCanonicalDigest(remappedPayload),
            },
          };
        } else {
          restoredGate = { ...gate, gateInstanceId };
        }
      }
      const restoredActivation: NodeActivation = {
        ...rest,
        activationId: activationIds[sourceActivation.activationId]!,
        frameInstanceId: frameIds[sourceActivation.frameInstanceId]!,
        ...(childFrameInstanceId !== undefined && own(frameIds, childFrameInstanceId)
          ? { childFrameInstanceId: frameIds[childFrameInstanceId]! }
          : {}),
        ...(loopActivationId !== undefined && own(loopIds, loopActivationId)
          ? { loopActivationId: loopIds[loopActivationId]! }
          : {}),
        ...(restoredGate ? { gate: restoredGate } : {}),
      };
      return [restoredActivation.activationId, restoredActivation];
    }),
  );
}

function restoreLoops(
  loops: readonly LoopActivation[],
  frameIds: Readonly<Record<string, string>>,
  activationIds: Readonly<Record<string, string>>,
  loopIds: Readonly<Record<string, string>>,
) {
  return record(
    loops.map(sourceLoop => {
      const loop: LoopActivation = {
        ...sourceLoop,
        loopActivationId: loopIds[sourceLoop.loopActivationId]!,
        parentActivationId: activationIds[sourceLoop.parentActivationId]!,
        frameInstanceId: frameIds[sourceLoop.frameInstanceId]!,
        iterations: sourceLoop.iterations.map(iterationRecord => ({
          ...iterationRecord,
          frameInstanceId:
            own(frameIds, iterationRecord.frameInstanceId) ?? iterationRecord.frameInstanceId,
        })),
        candidates: sourceLoop.candidates.map(candidateRecord => ({
          ...candidateRecord,
          iterationFrameId:
            candidateRecord.iterationFrameId === null
              ? null
              : (own(frameIds, candidateRecord.iterationFrameId) ??
                candidateRecord.iterationFrameId),
        })),
      };
      return [loop.loopActivationId, loop];
    }),
  );
}

function replayCheckpoint(
  input: InitForkInput,
  expectedInitial:
    | 'RunInitialized'
    | 'RunInitializedLangGraphV1'
    | 'RunInitializedLangGraphAttributedLoopV1',
):
  | { ok: true; source: RunFactsProjection; checkpoint: RunCheckpoint }
  | { ok: false; result: ForkResult } {
  const events = input.sourceEvents;
  if (
    !events.length ||
    events[0]?.kind !== expectedInitial ||
    events.some(
      (event, i) =>
        !isPlainObject(event) ||
        event.eventSeq !== i + 1 ||
        (i > 0 &&
          (event.kind === 'RunInitialized' ||
            event.kind === 'RunInitializedLangGraphV1' ||
            event.kind === 'RunInitializedLangGraphBridgeV1' ||
            event.kind === 'RunInitializedLangGraphCallV1' ||
            event.kind === 'RunInitializedLangGraphLoopV1' ||
            event.kind === 'RunInitializedLangGraphForkV1' ||
            event.kind === 'RunInitializedLangGraphAttributedLoopV1' ||
            event.kind === 'RunInitializedLangGraphScoredForkV1')),
    )
  ) {
    return { ok: false, result: rejectForkCode('invalid_source_events') };
  }
  const event = events.find(
    (event): event is Extract<KernelEvent, { kind: 'CheckpointRecorded' }> =>
      event.kind === 'CheckpointRecorded' &&
      isPlainObject(event.checkpoint) &&
      event.checkpoint.checkpointId === input.checkpointId,
  );
  if (!event || event.checkpoint.sourceEventSeq !== event.eventSeq) {
    return { ok: false, result: rejectForkCode('invalid_checkpoint') };
  }
  const checkpoint = event.checkpoint;
  if (checkpoint.checkpointVersion !== 'wf.ckpt/v2' || checkpoint.kind !== 'stage_completed') {
    return { ok: false, result: rejectForkCode('invalid_checkpoint') };
  }
  if (!checkpoint.resumable) {
    return { ok: false, result: rejectForkCode('fork_terminal_checkpoint') };
  }
  let source: RunFactsProjection;
  try {
    source = applyEvents(null, events.slice(0, event.eventSeq));
  } catch {
    return { ok: false, result: rejectForkCode('invalid_source_events') };
  }
  if (
    source.status !== 'running' ||
    checkpoint.sourceRunId !== source.runId ||
    checkpoint.sourceBundleDigest !== source.bundle.bundleDigest ||
    !activeFrame(source, checkpoint.targetFrameId) ||
    Object.values(source.attempts).some(attempt =>
      ['running', 'stopping', 'pending_compile', 'waiting_write_lock'].includes(attempt.status),
    ) ||
    Object.values(source.activations).some(activation => activation.gate?.status === 'open')
  ) {
    return { ok: false, result: rejectForkCode('fork_non_quiescent_checkpoint') };
  }

  return { ok: true, source, checkpoint };
}

function matchesCheckpoint(source: RunFactsProjection, checkpoint: RunCheckpoint): boolean {
  const cut = own(source.activations, checkpoint.completedActivationId);
  const frame = own(source.frames, checkpoint.targetFrameId);
  if (
    !cut ||
    !frame ||
    cut.status !== 'completed' ||
    cut.frameInstanceId !== frame.frameInstanceId ||
    frame.currentActivationId !== null ||
    frame.completedNodeOrder.at(-1) !== cut.activationId ||
    cut.nodeId !== checkpoint.completedNodeId ||
    cut.outcome !== checkpoint.completedOutcome ||
    cut.routedEdgeId !== checkpoint.routedEdgeId ||
    !cut.routedTarget ||
    !equalDigest(cut.routedTarget, checkpoint.nextTarget)
  ) {
    return false;
  }

  return true;
}
