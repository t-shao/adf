import type {
  ArtifactRef,
  Attempt,
  AttemptBase,
  AttemptTransitionedPayload,
  EvalGateSpec,
  EvalGateVerdict,
  KernelEvent,
  RunFactsProjection,
  TrajectoryProjection,
} from './types.js';
import { compatible, effectiveArtifacts, entries, own, validArtifact } from './utils.js';

function transition(attempt: Attempt, payload: AttemptTransitionedPayload): Attempt {
  const attemptBase: AttemptBase = {
    id: attempt.id,
    createdSeq: attempt.createdSeq,
    runId: attempt.runId,
    frameInstanceId: attempt.frameInstanceId,
    activationId: attempt.activationId,
    nodeId: attempt.nodeId,
    runner: attempt.runner,
    bindings: attempt.bindings,
    bindingDigest: attempt.bindingDigest,
    ...(attempt.writeScope === undefined ? {} : { writeScope: attempt.writeScope }),
  };
  const compiledContext = 'compiledContext' in attempt ? attempt.compiledContext : undefined;
  const envelope = () => {
    if (!compiledContext) {
      throw new Error('Missing compiled context');
    }
    return compiledContext;
  };
  switch (payload.nextStatus) {
    case 'compile_failed':
      return { ...attemptBase, status: payload.nextStatus, compileError: payload.error };
    case 'cancelled':
      return {
        ...attemptBase,
        status: payload.nextStatus,
        cancelReason: payload.cancelReason,
        ...(compiledContext ? { compiledContext } : {}),
      };
    case 'waiting_write_lock':
      return {
        ...attemptBase,
        status: payload.nextStatus,
        compiledContext: payload.compiledContext,
      };
    case 'running':
      return {
        ...attemptBase,
        status: payload.nextStatus,
        compiledContext: payload.compiledContext ?? envelope(),
      };
    case 'stopping':
      return {
        ...attemptBase,
        status: payload.nextStatus,
        compiledContext: envelope(),
        stopReason: payload.stopReason,
      };
    case 'stopped':
      if (attempt.status !== 'stopping') {
        throw new Error('Not stopping');
      }
      return {
        ...attemptBase,
        status: payload.nextStatus,
        compiledContext: envelope(),
        stopReason: attempt.stopReason,
      };
    case 'succeeded':
      return {
        ...attemptBase,
        status: payload.nextStatus,
        compiledContext: envelope(),
        outcome: payload.outcome,
        outputs: payload.outputs,
      };
    case 'failed':
      return {
        ...attemptBase,
        status: payload.nextStatus,
        compiledContext: envelope(),
        error: payload.error,
      };
  }
}
export function applyEvents(
  base: RunFactsProjection | null,
  events: readonly KernelEvent[],
): RunFactsProjection {
  let facts = base;
  for (const event of events) {
    const sequence = { eventSeq: event.eventSeq, idSeq: event.idSeqAfter };
    if (event.kind === 'RunInitialized') {
      if (facts) {
        throw new Error('Duplicate initialization');
      }
      facts = {
        runId: event.runId,
        status: 'running',
        bundle: event.bundle,
        baseline: event.baseline,
        rootFrameId: event.rootFrameId,
        frames: {},
        activations: {},
        loopActivations: {},
        inheritedFrozenPrefixes: [],
        ...event.forkRestored,
        attempts: {},
        writeLocks: {},
        checkpoints: {},
        recordedDecisions: {},
        ...sequence,
      };
      continue;
    }
    if (!facts) {
      throw new Error('Missing initialization');
    }
    const frames = { ...facts.frames };
    const activations = { ...facts.activations };
    const loopActivations = { ...facts.loopActivations };
    const attempts = { ...facts.attempts };
    const writeLocks = { ...facts.writeLocks };
    facts = { ...facts, ...sequence, frames, activations, loopActivations, attempts, writeLocks };
    switch (event.kind) {
      case 'RunTerminated':
        facts = {
          ...facts,
          status: event.status,
          ...(event.completedOutcome !== undefined
            ? { completedOutcome: event.completedOutcome }
            : {}),
          ...(event.code !== undefined ? { terminationCode: event.code } : {}),
          ...(event.message !== undefined ? { terminationMessage: event.message } : {}),
        };
        break;
      case 'FrameEntered':
        frames[event.frame.frameInstanceId] = event.frame;
        break;
      case 'FrameClosed':
        frames[event.frameInstanceId] = {
          ...frames[event.frameInstanceId]!,
          status: event.status,
          currentActivationId: null,
          ...(event.exitedOutcome !== undefined ? { exitedOutcome: event.exitedOutcome } : {}),
        };
        break;
      case 'ActivationEntered':
        activations[event.activation.activationId] = event.activation;
        frames[event.activation.frameInstanceId] = {
          ...frames[event.activation.frameInstanceId]!,
          currentActivationId: event.activation.activationId,
        };
        break;
      case 'ActivationUpdated': {
        const activation = activations[event.activationId]!;
        const frame = frames[activation.frameInstanceId]!;
        const { kind, eventSeq, occurredAt, idSeqAfter, activationId, ...fields } = event;
        activations[activationId] = { ...activation, ...fields };
        if (event.status === 'completed' || event.status === 'cancelled') {
          frames[activation.frameInstanceId] = {
            ...frame,
            currentActivationId:
              frame.currentActivationId === activationId ? null : frame.currentActivationId,
            completedNodeOrder:
              event.status === 'completed' && activation.status !== 'completed'
                ? [...frame.completedNodeOrder, activationId]
                : frame.completedNodeOrder,
          };
        }
        break;
      }
      case 'GateOpened':
        activations[event.activationId] = { ...activations[event.activationId]!, gate: event.gate };
        break;
      case 'GateClosed':
      case 'DecisionAccepted': {
        const gateId =
          event.kind === 'GateClosed' ? event.gateInstanceId : event.decision.gateInstanceId;
        const activation = Object.values(activations).find(
          activation => activation.gate?.gateInstanceId === gateId,
        )!;
        activations[activation.activationId] = {
          ...activation,
          gate:
            event.kind === 'GateClosed'
              ? { ...activation.gate!, status: 'cancelled' }
              : { ...activation.gate!, status: 'decided', decision: event.decision },
        };
        if (event.kind === 'DecisionAccepted') {
          facts = {
            ...facts,
            recordedDecisions: {
              ...facts.recordedDecisions,
              [event.decision.decisionId]: event.decision,
            },
          };
        }
        break;
      }
      case 'LoopOpened':
        loopActivations[event.loop.loopActivationId] = event.loop;
        break;
      case 'LoopIterationStarted': {
        const loop = loopActivations[event.loopActivationId]!;
        loopActivations[event.loopActivationId] = {
          ...loop,
          startedIterations: event.iteration.iteration,
          currentCarry: event.nextCarry,
          iterations: [...loop.iterations, event.iteration],
        };
        break;
      }
      case 'LoopIterationClosed': {
        const loop = loopActivations[event.loopActivationId]!;
        loopActivations[event.loopActivationId] = {
          ...loop,
          iterations: loop.iterations.map(iterationRecord =>
            iterationRecord.iteration === event.iteration
              ? {
                  ...iterationRecord,
                  status: event.status,
                  endReason: event.endReason,
                  ...(event.bodyOutcome !== undefined ? { bodyOutcome: event.bodyOutcome } : {}),
                  ...(event.abortFeedbackRef !== undefined
                    ? { abortFeedbackRef: event.abortFeedbackRef }
                    : {}),
                }
              : iterationRecord,
          ),
        };
        break;
      }
      case 'LoopCandidateRecorded': {
        const loop = loopActivations[event.loopActivationId]!;
        loopActivations[event.loopActivationId] = {
          ...loop,
          candidates: [...loop.candidates, event.candidate],
          incumbentIndex: event.nextIncumbentIndex,
        };
        break;
      }
      case 'LoopClosed':
        loopActivations[event.loopActivationId] = {
          ...loopActivations[event.loopActivationId]!,
          status: event.status,
          stopReason: event.stopReason,
          ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
        };
        break;
      case 'AttemptCreated':
        attempts[event.attempt.id] = event.attempt;
        break;
      case 'AttemptTransitioned': {
        const attempt = transition(attempts[event.attemptId]!, event);
        attempts[attempt.id] = attempt;
        if (attempt.writeScope !== undefined) {
          if (attempt.status === 'running') {
            Object.defineProperty(writeLocks, attempt.writeScope, {
              value: attempt.id,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          } else if (
            ['succeeded', 'failed', 'stopped'].includes(attempt.status) &&
            own(writeLocks, attempt.writeScope) === attempt.id
          ) {
            delete writeLocks[attempt.writeScope];
          }
        }
        break;
      }
      case 'CheckpointRecorded':
        facts = {
          ...facts,
          checkpoints: { ...facts.checkpoints, [event.checkpoint.checkpointId]: event.checkpoint },
        };
        break;
    }
  }
  if (!facts) {
    throw new Error('Missing initialization');
  }
  return facts;
}

export function resolveGraphOutputs(
  facts: RunFactsProjection,
  frameInstanceId: string,
  outcome: string,
):
  | { readonly ok: true; readonly outputs: Readonly<Record<string, ArtifactRef>> }
  | {
      readonly ok: false;
      readonly code: string;
      readonly port?: string;
      readonly message: string;
    } {
  const frame = own(facts.frames, frameInstanceId);
  const outcomeDefinition = frame && own(facts.bundle.graphs[frame.graphDigest]!.outcomes, outcome);
  if (!outcomeDefinition) {
    return { ok: false, code: 'invalid_outcome', message: 'Unknown frame or outcome' };
  }
  const available = effectiveArtifacts(facts, frameInstanceId);
  const pairs: [string, ArtifactRef][] = [];
  for (const [port, spec] of entries(outcomeDefinition.outputs)) {
    const ref = own(available, port);
    if (!ref || !validArtifact(ref) || !compatible(ref, spec)) {
      return {
        ok: false,
        code: 'invalid_graph_output',
        port,
        message: 'Missing or incompatible output',
      };
    }
    pairs.push([port, ref]);
  }
  return { ok: true, outputs: Object.fromEntries(pairs) };
}
export function projectTrajectory(facts: RunFactsProjection): TrajectoryProjection {
  return {
    runId: facts.runId,
    status: facts.status,
    bundleDigest: facts.bundle.bundleDigest,
    ...(facts.completedOutcome !== undefined ? { completedOutcome: facts.completedOutcome } : {}),
    ...(facts.baseline.forkOrigin ? { forkOrigin: facts.baseline.forkOrigin } : {}),
    totalAttempts: Object.keys(facts.attempts).length,
    loops: Object.values(facts.loopActivations)
      .sort(
        (left, right) =>
          Number(left.loopActivationId.split(':').at(-1)) -
          Number(right.loopActivationId.split(':').at(-1)),
      )
      .map(loop => ({
        loopActivationId: loop.loopActivationId,
        nodeId: loop.nodeId,
        status: loop.status,
        startedIterations: loop.startedIterations,
        maxIterations: loop.maxIterations,
        ...(loop.stopReason ? { stopReason: loop.stopReason } : {}),
        incumbent: loop.incumbentIndex === null ? null : loop.candidates[loop.incumbentIndex]!,
        iterations: loop.iterations,
        candidates: loop.candidates,
      })),
    attempts: Object.values(facts.attempts)
      .sort((left, right) => left.createdSeq - right.createdSeq)
      .map(attempt => ({
        attemptId: attempt.id,
        frameInstanceId: attempt.frameInstanceId,
        nodeId: attempt.nodeId,
        runner: attempt.runner,
        status: attempt.status,
        ...('compiledContext' in attempt && attempt.compiledContext
          ? { envelopeDigest: attempt.compiledContext.envelopeDigest }
          : {}),
        ...(attempt.status === 'succeeded' ? { outcome: attempt.outcome } : {}),
      })),
  };
}
export function evaluateEvalGate(
  spec: EvalGateSpec,
  baselineReport: ArtifactRef,
  proposedReport: ArtifactRef,
): EvalGateVerdict {
  const reject = (reasonCode: EvalGateVerdict['reasonCode']): EvalGateVerdict => ({
    gateId: spec.gateId,
    decision: 'reject',
    reasonCode,
    message: reasonCode,
  });
  if (
    baselineReport?.kind !== 'eval-report' ||
    proposedReport?.kind !== 'eval-report' ||
    !validArtifact(baselineReport) ||
    !validArtifact(proposedReport)
  ) {
    return reject('invalid_report');
  }
  const baselinePayload = baselineReport.evalReport!;
  const proposedPayload = proposedReport.evalReport!;
  if (
    baselinePayload.evalSpecDigest !== spec.evalSpecDigest ||
    proposedPayload.evalSpecDigest !== spec.evalSpecDigest
  ) {
    return reject('eval_spec_mismatch');
  }
  if ((spec.requireBaselineHardGatePass ?? true) && !baselinePayload.hardGatePassed) {
    return reject('baseline_hard_gate_failed');
  }
  if (!proposedPayload.hardGatePassed) {
    return reject('proposed_hard_gate_failed');
  }
  const baselineScore = own(baselinePayload.metrics, spec.objectiveMetric);
  const proposedScore = own(proposedPayload.metrics, spec.objectiveMetric);
  if (
    baselineScore === undefined ||
    proposedScore === undefined ||
    !Number.isFinite(baselineScore) ||
    !Number.isFinite(proposedScore)
  ) {
    return reject('missing_metric');
  }
  const delta =
    spec.direction === 'maximize' ? proposedScore - baselineScore : baselineScore - proposedScore;
  const improved = delta >= spec.minImprovement;
  const reasonCode = improved ? 'improved' : 'insufficient_improvement';
  return {
    gateId: spec.gateId,
    decision: improved ? 'accept' : 'reject',
    reasonCode,
    baselineScore: Object.is(baselineScore, -0) ? 0 : baselineScore,
    proposedScore: Object.is(proposedScore, -0) ? 0 : proposedScore,
    // The comparison above remains valid on overflow for any finite minimum
    // improvement. Omit an unrepresentable delta from the serialized verdict.
    ...(Number.isFinite(delta) ? { delta: Object.is(delta, -0) ? 0 : delta } : {}),
    message: reasonCode,
  };
}
