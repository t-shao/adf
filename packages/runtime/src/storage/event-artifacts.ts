import type {
  ArtifactRef,
  GateState,
  KernelEvent,
  LoopActivation,
  LoopCandidateRecord,
  LoopIterationRecord,
  NodeActivation,
} from '@adf/kernel';

function gateArtifacts(gate: GateState | undefined): ArtifactRef[] {
  return gate
    ? [
        ...gate.bindings.map(binding => binding.ref),
        ...(gate.decision?.feedbackRef ? [gate.decision.feedbackRef] : []),
      ]
    : [];
}

function activationArtifacts(activation: NodeActivation): ArtifactRef[] {
  return [...Object.values(activation.producedArtifacts), ...gateArtifacts(activation.gate)];
}

function iterationArtifacts(iteration: LoopIterationRecord): ArtifactRef[] {
  return [
    ...Object.values(iteration.entryCarry),
    ...(iteration.abortFeedbackRef ? [iteration.abortFeedbackRef] : []),
  ];
}

function candidateArtifacts(candidate: LoopCandidateRecord): ArtifactRef[] {
  return [candidate.candidateRef, candidate.reportRef];
}

function loopArtifacts(loop: LoopActivation): ArtifactRef[] {
  return [
    ...Object.values(loop.frozenParentInputs),
    ...Object.values(loop.currentCarry),
    ...loop.iterations.flatMap(iterationArtifacts),
    ...loop.candidates.flatMap(candidateArtifacts),
  ];
}

/** Only typed artifact-bearing event positions; business port names are never interpreted. */
export function eventArtifacts(event: KernelEvent): ArtifactRef[] {
  switch (event.kind) {
    case 'RunInitialized':
    case 'RunInitializedLangGraphV1':
    case 'RunInitializedLangGraphBridgeV1':
    case 'RunInitializedLangGraphCallV1':
    case 'RunInitializedLangGraphLoopV1':
    case 'RunInitializedLangGraphForkV1':
    case 'RunInitializedLangGraphAttributedLoopV1':
    case 'RunInitializedLangGraphScoredForkV1':
      return [
        ...Object.values(event.baseline.entryArtifacts),
        ...Object.values(event.forkRestored?.frames ?? {}).flatMap(frame =>
          Object.values(frame.inputBindings),
        ),
        ...Object.values(event.forkRestored?.activations ?? {}).flatMap(activationArtifacts),
        ...Object.values(event.forkRestored?.loopActivations ?? {}).flatMap(loopArtifacts),
      ];
    case 'FrameEntered':
      return Object.values(event.frame.inputBindings);
    case 'ActivationEntered':
      return activationArtifacts(event.activation);
    case 'ActivationUpdated':
      return Object.values(event.producedArtifacts ?? {});
    case 'GateOpened':
      return gateArtifacts(event.gate);
    case 'DecisionAccepted':
      return event.decision.feedbackRef ? [event.decision.feedbackRef] : [];
    case 'LoopOpened':
      return loopArtifacts(event.loop);
    case 'LoopIterationStarted':
      return [...iterationArtifacts(event.iteration), ...Object.values(event.nextCarry)];
    case 'LoopIterationClosed':
      return event.abortFeedbackRef ? [event.abortFeedbackRef] : [];
    case 'LoopCandidateRecorded':
      return candidateArtifacts(event.candidate);
    case 'AttemptCreated':
      return event.attempt.bindings.map(binding => binding.ref);
    case 'AttemptTransitioned':
      if (event.nextStatus === 'succeeded') {
        return Object.values(event.outputs);
      }
      return 'compiledContext' in event && event.compiledContext
        ? event.compiledContext.inputs.map(binding => binding.ref)
        : [];
    case 'CheckpointRecorded':
      // Pointer-only summary refers to artifacts already pinned by preceding events.
      return [];
    default:
      return [];
  }
}
