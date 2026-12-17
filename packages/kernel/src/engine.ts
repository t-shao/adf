import { computeCanonicalDigest, isPlainObject, normalizeJsonValue } from './digest.js';
import {
  type Artifacts,
  accepted,
  activeActivation,
  activeFrame,
  equalDigest,
  graphInputProblem,
  sameKeys,
  Transaction,
  waiting,
} from './transaction.js';
import type {
  AdvanceMeta,
  AdvanceResult,
  Attempt,
  AttemptReportedSignal,
  ExecStepNode,
  FlowRequestedSignal,
  InitRunInput,
  NodeActivation,
  RunBaselineSnapshot,
  RunFactsProjection,
  Signal,
} from './types.js';
import {
  compatible,
  computeBindingDigest,
  computeEnvelopeDigest,
  entries,
  nonempty,
  own,
  record,
  validArtifact,
  validCompiledEnvelope,
} from './utils.js';
import { validateBundle } from './validator.js';

const reject = (code: string, message = code): AdvanceResult => ({
  outcome: { accepted: false, code, message },
  events: [],
  intents: [],
  waitingReasons: [],
});
export function initRun(input: InitRunInput, meta: AdvanceMeta): AdvanceResult {
  if (!isPlainObject(input)) {
    return reject('invalid_baseline');
  }
  let bundle: InitRunInput['bundle'];
  try {
    bundle = input.bundle;
  } catch {
    return reject('invalid_baseline');
  }
  const validation = validateBundle(bundle);
  if (!validation.valid) {
    return reject(
      'invalid_bundle',
      validation.diagnostics.map(diagnostic => diagnostic.message).join('; '),
    );
  }
  try {
    input = normalizeJsonValue(input);
  } catch {
    return reject('invalid_baseline');
  }
  if (
    !nonempty(input.runId) ||
    typeof meta?.now !== 'string' ||
    !isPlainObject(input.parameters) ||
    !isPlainObject(input.entryArtifacts) ||
    (input.repositories !== undefined &&
      (!isPlainObject(input.repositories) ||
        Object.values(input.repositories).some(
          repo =>
            !isPlainObject(repo) ||
            !nonempty(repo.repoId) ||
            !nonempty(repo.baseCommit) ||
            (repo.targetBranch !== undefined && typeof repo.targetBranch !== 'string'),
        ))) ||
    !['production', 'debug'].includes(input.runMode)
  ) {
    return reject('invalid_baseline');
  }
  const graph = input.bundle.graphs[input.bundle.entry]!;
  const problem = graphInputProblem(graph, input.entryArtifacts);
  if (problem) {
    return reject(problem.code, `${problem.message}: ${problem.port}`);
  }
  if (Object.values(input.entryArtifacts).some(ref => !validArtifact(ref))) {
    return reject('invalid_entry_artifact');
  }
  if (Object.keys(input.entryArtifacts).some(port => !Object.hasOwn(graph.inputs, port))) {
    return reject('invalid_entry_artifact', 'Unknown entry port');
  }
  if (
    meta.orchestrationEntry &&
    (meta.orchestrationEntry.backend !== 'langgraph-v1' ||
      meta.orchestrationEntry.nodeId !== graph.entryNodeId ||
      Boolean(meta.orchestrationEntry.staticCall) !==
        Object.values(graph.nodes).some(node => node.kind === 'call') ||
      Boolean(meta.orchestrationEntry.staticLoop) !==
        Object.values(graph.nodes).some(node => node.kind === 'loop') ||
      (meta.orchestrationEntry.attributedLoop && !meta.orchestrationEntry.staticLoop) ||
      [
        meta.orchestrationEntry.staticCall,
        meta.orchestrationEntry.staticLoop,
        meta.orchestrationEntry.parallelBridge,
      ].filter(Boolean).length > 1)
  ) {
    return reject('invalid_orchestration_entry');
  }
  const tx = new Transaction(input.runId, meta);
  const baseline: RunBaselineSnapshot = {
    runId: input.runId,
    bundleDigest: input.bundle.bundleDigest,
    runMode: input.runMode,
    parameters: input.parameters,
    entryArtifacts: input.entryArtifacts,
    ...(meta.orchestrationEntry === undefined
      ? {}
      : { orchestration: meta.orchestrationEntry.backend }),
    ...(input.repositories !== undefined ? { repositories: input.repositories } : {}),
  };
  const rootFrameId = tx.id('frame');
  tx.emit({
    kind: meta.orchestrationEntry?.attributedLoop
      ? 'RunInitializedLangGraphAttributedLoopV1'
      : meta.orchestrationEntry?.staticLoop
        ? 'RunInitializedLangGraphLoopV1'
        : meta.orchestrationEntry?.staticCall
          ? 'RunInitializedLangGraphCallV1'
          : meta.orchestrationEntry?.parallelBridge
            ? 'RunInitializedLangGraphBridgeV1'
            : meta.orchestrationEntry
              ? 'RunInitializedLangGraphV1'
              : 'RunInitialized',
    runId: input.runId,
    bundle: input.bundle,
    baseline,
    rootFrameId,
  });
  tx.enterFrame(input.bundle.entry, input.entryArtifacts, null, {}, rootFrameId);
  tx.enterNode(rootFrameId, meta.orchestrationEntry?.nodeId ?? graph.entryNodeId);
  tx.grantLocks();
  return tx.result();
}

export function advance(
  facts: RunFactsProjection,
  signal: Signal,
  meta: AdvanceMeta,
): AdvanceResult {
  if (!isPlainObject(signal) || typeof meta?.now !== 'string') {
    return reject('invalid_signal');
  }
  try {
    signal = normalizeJsonValue(signal);
  } catch {
    return rejectMalformedSignal(facts, signal);
  }
  if (!nonempty(signal.id)) {
    return reject('invalid_signal');
  }
  if (signal.kind === 'FlowRequested' && !nonempty(signal.actorId)) {
    return reject('invalid_signal');
  }
  if (
    signal.kind === 'DecisionRecorded' &&
    ![signal.decisionId, signal.gateInstanceId, signal.bindingDigest, signal.actorId].every(
      nonempty,
    )
  ) {
    return reject('invalid_decision');
  }
  const tx = new Transaction(facts.runId, meta, facts);
  // Return rejected or idempotent signals before phase-2 arbitration.
  let immediateResult: AdvanceResult | undefined;
  if (signal.kind === 'DecisionRecorded') {
    immediateResult = handleDecision(tx, facts, signal);
  } else if (signal.kind === 'AttemptReported') {
    immediateResult = handleAttemptReport(tx, facts, signal);
  } else {
    immediateResult = handleFlowRequest(tx, facts, signal);
  }
  if (immediateResult !== undefined) {
    return immediateResult;
  }
  tx.grantLocks();
  return tx.result();
}

export { initFork } from './fork.js';

function handleSubmit(
  tx: Transaction,
  facts: RunFactsProjection,
  signal: Extract<FlowRequestedSignal, { action: 'submit' }>,
): AdvanceResult | undefined {
  if (!nonempty(signal.targetActivationId)) {
    return reject('invalid_signal');
  }
  const activation = own(facts.activations, signal.targetActivationId);
  if (
    activation?.status !== 'awaiting_submit' ||
    !activeFrame(facts, activation.frameInstanceId) ||
    facts.frames[activation.frameInstanceId]!.currentActivationId !== activation.activationId
  ) {
    return reject('stale_activation');
  }
  if (!tx.checkNodeInputs(activation, tx.node(activation))) {
    return reject('invalid_input', tx.bindingFailure!.message);
  }
  tx.emit({
    kind: 'ActivationUpdated',
    activationId: activation.activationId,
    status: 'active',
  });
  tx.startActivation(tx.activation(activation.activationId), tx.node(activation));

  return undefined;
}

function handleRetryStep(
  tx: Transaction,
  facts: RunFactsProjection,
  signal: Extract<FlowRequestedSignal, { action: 'retry_step' }>,
): AdvanceResult | undefined {
  if (!nonempty(signal.targetActivationId) || !nonempty(signal.failedAttemptId)) {
    return reject('invalid_signal');
  }
  const activation = own(facts.activations, signal.targetActivationId);
  const failedAttempt = own(facts.attempts, signal.failedAttemptId);
  if (
    !activeActivation(facts, activation) ||
    activation.currentAttemptId !== failedAttempt?.id ||
    !failedAttempt ||
    !(failedAttempt.status === 'failed' || failedAttempt.status === 'compile_failed')
  ) {
    return reject('stale_attempt');
  }
  const node = tx.node(activation);
  if (node.kind !== 'exec') {
    return reject('stale_activation');
  }
  tx.createAttempt(activation, node, failedAttempt.bindings);

  return undefined;
}

function handleAbortIteration(
  tx: Transaction,
  facts: RunFactsProjection,
  signal: Extract<FlowRequestedSignal, { action: 'abort_iteration' }>,
): AdvanceResult | undefined {
  if (!nonempty(signal.expectedIterationFrameId)) {
    return reject('invalid_signal');
  }
  const frame = own(facts.frames, signal.expectedIterationFrameId);
  if (
    !frame ||
    !activeFrame(facts, frame.frameInstanceId) ||
    frame.loopActivationId === undefined
  ) {
    return reject('stale_iteration');
  }
  const loop = own(facts.loopActivations, frame.loopActivationId);
  const iterationRecord = loop?.iterations.find(
    iterationRecord => iterationRecord.frameInstanceId === frame.frameInstanceId,
  );
  if (
    loop?.status !== 'active' ||
    !iterationRecord ||
    iterationRecord.status !== 'running' ||
    loop.startedIterations !== iterationRecord.iteration
  ) {
    return reject('stale_iteration');
  }
  const node = tx.node(tx.activation(loop.parentActivationId));
  if (node.kind !== 'loop') {
    return reject('stale_iteration');
  }
  const carry = { ...iterationRecord.entryCarry };
  const feedbackTarget = entries(node.carry).find(
    ([, carrySpec]) => carrySpec.acceptAbortFeedback,
  )?.[0];
  if (signal.feedbackRef !== undefined) {
    if (!validArtifact(signal.feedbackRef)) {
      return reject('invalid_feedback');
    }
    if (feedbackTarget !== undefined) {
      const spec = facts.bundle.graphs[node.bodyGraphDigest]!.inputs[feedbackTarget]!;
      if (!compatible(signal.feedbackRef, spec)) {
        return reject('invalid_feedback');
      }
      Object.defineProperty(carry, feedbackTarget, {
        value: signal.feedbackRef,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  tx.closeFrames(
    frame.frameInstanceId,
    loop.loopActivationId,
    signal.reason ?? 'aborted_by_control',
  );
  tx.emit({
    kind: 'LoopIterationClosed',
    loopActivationId: loop.loopActivationId,
    iteration: iterationRecord.iteration,
    status: 'aborted',
    endReason: 'aborted_by_control',
    ...(signal.feedbackRef !== undefined ? { abortFeedbackRef: signal.feedbackRef } : {}),
  });
  if (loop.startedIterations >= loop.maxIterations) {
    tx.closeLoop(tx.loop(loop.loopActivationId), node, 'budget_exhausted');
  } else {
    tx.startIteration(loop.loopActivationId, node, carry);
  }

  return undefined;
}

function rejectMalformedSignal(facts: RunFactsProjection, signal: Signal): AdvanceResult {
  // Preserve the established rejection codes for malformed callback payloads without re-throwing getter errors.
  try {
    if (signal.kind === 'AttemptReported') {
      const attempt =
        typeof signal.attemptId === 'string' ? own(facts.attempts, signal.attemptId) : undefined;
      if (!attempt) {
        return reject('stale_attempt');
      }
      if (signal.state !== 'stopped') {
        const activation = own(facts.activations, attempt.activationId);
        const compiling = signal.state === 'compiled' || signal.state === 'compile_failed';
        if (
          facts.status !== 'running' ||
          !activeActivation(facts, activation) ||
          activation.currentAttemptId !== attempt.id ||
          attempt.status !== (compiling ? 'pending_compile' : 'running')
        ) {
          return reject('stale_attempt');
        }
      } else if (attempt.status !== 'stopping') {
        return reject('stale_attempt');
      }
      if (signal.state === 'compiled') {
        return reject('invalid_compiled_context');
      }
      if (signal.state === 'succeeded') {
        return reject('invalid_outputs');
      }
    }
    if (signal.kind === 'DecisionRecorded') {
      return reject(
        own(facts.recordedDecisions, signal.decisionId)
          ? 'idempotency_conflict'
          : 'invalid_decision',
      );
    }
    if (signal.kind === 'FlowRequested' && signal.action === 'abort_iteration') {
      return reject('invalid_feedback');
    }
  } catch {
    return reject('invalid_signal');
  }
  return reject('invalid_signal');
}

function handleDecision(
  tx: Transaction,
  facts: RunFactsProjection,
  signal: Extract<Signal, { kind: 'DecisionRecorded' }>,
): AdvanceResult | undefined {
  const { gateInstanceId, bindingDigest, actorId, outcome, reason, feedbackRef, decisionId } =
    signal;
  if (typeof decisionId !== 'string') {
    return reject('invalid_decision');
  }
  const existing = own(facts.recordedDecisions, decisionId);
  let payloadDigest: string;
  try {
    payloadDigest = computeCanonicalDigest({
      gateInstanceId,
      bindingDigest,
      actorId,
      outcome,
      reason,
      feedbackRef,
    });
  } catch {
    return reject(existing ? 'idempotency_conflict' : 'invalid_decision');
  }
  if (existing) {
    return existing.payloadDigest === payloadDigest
      ? { outcome: accepted, events: [], intents: [], waitingReasons: waiting(facts) }
      : reject('idempotency_conflict');
  }
  if (
    typeof gateInstanceId !== 'string' ||
    typeof bindingDigest !== 'string' ||
    typeof actorId !== 'string' ||
    (reason !== undefined && typeof reason !== 'string')
  ) {
    return reject('invalid_decision');
  }
  const activation = Object.values(facts.activations).find(
    activation => activation.gate?.gateInstanceId === gateInstanceId,
  );
  if (
    facts.status !== 'running' ||
    !activeActivation(facts, activation) ||
    activation.gate?.status !== 'open'
  ) {
    return reject('stale_gate');
  }
  if (activation.gate.bindingDigest !== bindingDigest) {
    return reject('binding_digest_mismatch');
  }
  const node = tx.node(activation);
  if (node.kind !== 'gate' || !node.outcomes.includes(outcome)) {
    return reject('invalid_outcome');
  }
  let outputs: Artifacts = {};
  if (feedbackRef !== undefined) {
    if (
      outcome !== 'reject' ||
      !node.rejectFeedbackOutput ||
      !validArtifact(feedbackRef) ||
      !compatible(feedbackRef, node.rejectFeedbackOutput.spec)
    ) {
      return reject('invalid_feedback');
    }
    outputs = record([[node.rejectFeedbackOutput.port, feedbackRef]]);
  }
  if (outcome === 'pass') {
    outputs = record(
      activation.gate.bindings
        .filter(
          binding =>
            node.publishApprovedInputs === undefined ||
            node.publishApprovedInputs.includes(binding.consumerPort),
        )
        .map(binding => [binding.consumerPort, binding.ref]),
    );
  }
  tx.emit({
    kind: 'DecisionAccepted',
    decision: {
      decisionId,
      gateInstanceId,
      bindingDigest,
      actorId,
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      ...(feedbackRef !== undefined ? { feedbackRef } : {}),
      payloadDigest,
      decidedAt: tx.meta.now,
    },
  });
  tx.complete(activation, outcome, outputs);

  return undefined;
}

function handleAttemptReport(
  tx: Transaction,
  facts: RunFactsProjection,
  signal: Extract<Signal, { kind: 'AttemptReported' }>,
): AdvanceResult | undefined {
  if (!nonempty(signal.attemptId)) {
    return reject('invalid_signal');
  }
  if (!['compiled', 'compile_failed', 'succeeded', 'failed', 'stopped'].includes(signal.state)) {
    return reject('invalid_signal');
  }
  const attempt = own(facts.attempts, signal.attemptId);
  if (!attempt) {
    return reject('stale_attempt');
  }
  if (signal.state === 'stopped') {
    if (attempt.status !== 'stopping') {
      return reject('stale_attempt');
    }
    tx.emit({ kind: 'AttemptTransitioned', attemptId: attempt.id, nextStatus: 'stopped' });
  } else {
    const activation = own(facts.activations, attempt.activationId);
    if (
      facts.status !== 'running' ||
      !activeActivation(facts, activation) ||
      activation.currentAttemptId !== attempt.id
    ) {
      return reject('stale_attempt');
    }
    const node = tx.node(activation);
    if (node.kind !== 'exec') {
      return reject('stale_attempt');
    }
    if (signal.state === 'compiled' || signal.state === 'compile_failed') {
      return handleCompilationReport(tx, attempt, signal);
    }
    return handleExecutionReport(tx, attempt, activation, node, signal);
  }

  return undefined;
}

function handleCompilationReport(
  tx: Transaction,
  attempt: Attempt,
  signal: Extract<AttemptReportedSignal, { state: 'compiled' | 'compile_failed' }>,
): AdvanceResult | undefined {
  if (attempt.status !== 'pending_compile') {
    return reject('stale_attempt');
  }
  if (signal.state === 'compile_failed') {
    if (typeof signal.error !== 'string') {
      return reject('invalid_signal');
    }
    tx.emit({
      kind: 'AttemptTransitioned',
      attemptId: attempt.id,
      nextStatus: 'compile_failed',
      error: signal.error,
    });
  } else {
    const envelope = signal.compiledContext;
    try {
      if (
        !validCompiledEnvelope(envelope) ||
        !equalDigest(envelope.plugin, attempt.runner) ||
        computeBindingDigest(envelope.inputs) !== attempt.bindingDigest ||
        computeEnvelopeDigest(envelope) !== envelope.envelopeDigest
      ) {
        return reject('invalid_compiled_context');
      }
    } catch {
      return reject('invalid_compiled_context');
    }
    if (attempt.writeScope !== undefined) {
      tx.emit({
        kind: 'AttemptTransitioned',
        attemptId: attempt.id,
        nextStatus: 'waiting_write_lock',
        compiledContext: envelope,
      });
    } else {
      tx.startAttempt(attempt, envelope);
    }
  }

  return undefined;
}

function handleExecutionReport(
  tx: Transaction,
  attempt: Attempt,
  activation: NodeActivation,
  node: ExecStepNode,
  signal: Extract<AttemptReportedSignal, { state: 'succeeded' | 'failed' }>,
): AdvanceResult | undefined {
  if (attempt.status !== 'running') {
    return reject('stale_attempt');
  }
  if (signal.state === 'failed') {
    if (typeof signal.error !== 'string') {
      return reject('invalid_signal');
    }
    tx.emit({
      kind: 'AttemptTransitioned',
      attemptId: attempt.id,
      nextStatus: 'failed',
      error: signal.error,
    });
  } else {
    if (!node.outcomes.includes(signal.outcome)) {
      return reject('invalid_outcome');
    }
    if (
      !isPlainObject(signal.outputs) ||
      !sameKeys(signal.outputs, node.outputs) ||
      entries(node.outputs).some(([port, spec]) => {
        const ref = own(signal.outputs, port);
        return (
          !ref ||
          !validArtifact(ref) ||
          !compatible(ref, spec) ||
          ref.producerAttemptId !== attempt.id
        );
      })
    ) {
      return reject('invalid_outputs');
    }
    tx.emit({
      kind: 'AttemptTransitioned',
      attemptId: attempt.id,
      nextStatus: 'succeeded',
      outcome: signal.outcome,
      outputs: signal.outputs,
    });
    tx.complete(activation, signal.outcome, signal.outputs);
  }

  return undefined;
}

function handleFlowRequest(
  tx: Transaction,
  facts: RunFactsProjection,
  signal: Signal,
): AdvanceResult | undefined {
  if (
    signal.kind !== 'FlowRequested' ||
    !['cancel', 'submit', 'retry_step', 'abort_iteration'].includes(signal.action) ||
    (signal.reason !== undefined && typeof signal.reason !== 'string')
  ) {
    return reject('invalid_signal');
  }
  if (facts.status !== 'running') {
    return reject('stale_run');
  }
  switch (signal.action) {
    case 'cancel':
      tx.terminate('cancelled', 'cancelled', signal.reason ?? 'cancelled');
      break;
    case 'submit':
      return handleSubmit(tx, facts, signal);
    case 'retry_step':
      return handleRetryStep(tx, facts, signal);
    case 'abort_iteration':
      return handleAbortIteration(tx, facts, signal);
  }

  return undefined;
}
