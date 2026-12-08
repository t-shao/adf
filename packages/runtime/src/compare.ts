import {
  applyEvents,
  type CompiledEnvelope,
  canonicalJson,
  computeCanonicalDigest,
  type EvalGateSpec,
  evaluateEvalGate,
  type GraphPathStep,
  type LoopActivation,
  type LoopCandidateRecord,
  type RunFactsProjection,
} from '@adf/kernel';
import type { VerifiedEvalManifest } from '@adf/plugin-sdk';
import { type CompareParams, type CompareResult, RpcFault } from '@adf/protocol';
import { verifyEvalManifest } from './execution/eval-manifest.js';
import type { RunSnapshot } from './preview.js';
import type { BlobStore } from './storage/blob-store.js';

export interface ControlledExperimentSpec {
  readonly experimentId: string;
  readonly sourceRunId: string;
  readonly sourceCheckpointId: string;
  readonly sourceEventSeq: number;
  readonly sourceBundleDigest: string;
  readonly targetLoopPath: readonly GraphPathStep[];
  readonly targetLoopNodeId: string;
  readonly evalSpecManifestDigest: string;
  readonly evalGateSpec: EvalGateSpec;
  readonly permissionPolicyDigest: string;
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
      !Array.isArray(spec.targetLoopPath) ||
      !spec.targetLoopPath.every(
        step =>
          step && typeof step.nodeId === 'string' && ['call', 'loop_body'].includes(step.slot),
      ) ||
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
        spec.permissionPolicyDigest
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

function policiesMatch(
  snapshot: RunSnapshot,
  loop: LoopActivation,
  spec: ControlledExperimentSpec,
) {
  return Object.values(snapshot.facts.attempts)
    .filter(attempt => inIteration(snapshot.facts, attempt.frameInstanceId, loop))
    .every(attempt => {
      if (!('compiledContext' in attempt) || !attempt.compiledContext) {
        return attempt.status === 'compile_failed' || attempt.status === 'cancelled';
      }
      return (
        computeCanonicalDigest(attempt.compiledContext.toolPermissions ?? {}) ===
          spec.permissionPolicyDigest &&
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

function loopControls(
  sides: readonly RunSnapshot[],
  spec: ControlledExperimentSpec,
  source?: RunFactsProjection,
) {
  const loops = sides.map(side => matchingLoops(side.facts, spec));
  const starts = sides.map(side => matchingLoops(applyEvents(null, side.events.slice(0, 1)), spec));
  const startBudgets = starts.map(matches => (matches.length === 1 ? budget(matches[0]!) : null));
  const endBudgets = loops.map(matches => (matches.length === 1 ? budget(matches[0]!) : null));
  const sourceLoops = source ? matchingLoops(source, spec) : [];
  const sourceBudget = sourceLoops.length === 1 ? budget(sourceLoops[0]!) : null;
  const reason = [...loops, ...starts, sourceLoops].some(matches => matches.length > 1)
    ? 'loop_instance_ambiguous'
    : [...loops, ...starts].some(matches => matches.length !== 1)
      ? 'loop_instance_not_found'
      : !equal(startBudgets[0], startBudgets[1]) ||
          (sourceBudget !== null && !equal(startBudgets[0], sourceBudget))
        ? 'loop_budget_mismatch'
        : undefined;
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
          policiesMatch(side, controls.loops[index]![0]!, spec),
      ),
    {
      expectedManifest: spec.evalSpecManifestDigest,
      expectedPolicy: spec.permissionPolicyDigest,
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
  const controlEvidence: Record<string, unknown> = {};
  const check: Check = (name, valid, evidence = valid, reason = name) => {
    controlEvidence[name] = { valid, evidence };
    if (!valid) {
      reasons.push(reason);
    }
  };
  const sides = [left, right] as const;
  const source = sourceCheckpoint(spec, getRun);
  checkRunControls(check, sides, spec, params, experimentDigest, source);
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
