import { createHash } from 'node:crypto';
import { type AssetRef, computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import type { RunArchive } from '../archive.js';
import type { MemorySelection, SourcedFeedback } from '../feedback/evidence.js';
import { fields, validText } from '../feedback/scope.js';
import { readDevelopmentTrajectory } from '../trajectory.js';
import {
  type AssetChange,
  materialize,
  type RevisionAsset,
  type RsiTarget,
  revise,
} from './assets.js';
import { checkHypothesis, type Hypothesis } from './hypothesis.js';

export interface ReflectionRequest {
  readonly target: RsiTarget;
  readonly topics: readonly string[];
  /** First citation supplies the complete trajectory. The others are development history. */
  readonly hypothesis: Hypothesis;
  readonly original?: string;
  readonly candidate?: AssetChange;
}

interface ReflectionState {
  readonly history: readonly SourcedFeedback[];
  readonly selected: SourcedFeedback;
  readonly scope: MemorySelection;
  readonly snapshot: string;
  readonly assets: readonly RevisionAsset[];
  readonly revision: number;
  readonly documentIds: readonly string[];
}

/** Resolve a development verdict from this run. Never accept a caller's report, an
 * alternate attempt with equal content or an unbound trajectory export. */
function developmentTrial(archive: RunArchive, python: string, state: ReflectionState) {
  const { document } = state.selected;
  const { attemptId, trial, implementation, reportDigest, role, workflow } = document;
  if (
    document.kind !== 'fact' ||
    !document.taskDigest ||
    !attemptId ||
    (!trial && (workflow !== 'compiler-opt' || role !== 'generate'))
  )
    throw new Error('Expected a measured development trial');
  const verifier = archive.attempt(attemptId);
  const evaluation = archive.context(attemptId);
  // The compiler fixes the producer's output, but the verifier names its input.
  const inputs = Object.values(evaluation?.inputs ?? {});
  const producerId =
    trial?.producerId ?? (inputs.length === 1 ? inputs[0]!.producerAttemptId : undefined);
  if (!producerId || !evaluation || (!trial && evaluation.role !== 'evaluate'))
    throw new Error('Missing development trial inputs');
  const producer = archive.attempt(producerId);
  const source = archive.context(producerId);
  const port = trial?.port ?? 'candidate';
  const ref = producer.ref(port);
  const outcome = verifier.result.outcome;
  if (
    source?.trajectory?.partition !== 'development' ||
    source.role !== role ||
    source.inputs.adfMemory?.digest !== state.snapshot ||
    source.manifestDigest !== evaluation.manifestDigest ||
    evaluation.role === role ||
    (outcome !== 'pass' && outcome !== 'reject') ||
    (trial &&
      (source.nodeDigest !== trial.nodeDigest ||
        ref.digest !== trial.candidateDigest ||
        outcome !== trial.outcome)) ||
    (implementation &&
      (ref.digest !== implementation.candidateDigest ||
        producer.envelopeDigest !== implementation.generatorEnvelopeDigest))
  )
    throw new Error('Development trial has no matching source');
  const report = archive.verifiedReport(ref, attemptId);
  const link = { attemptId, envelopeDigest: verifier.envelopeDigest };
  if (
    (report?.digest ?? digest([link, ref, outcome])) !== reportDigest ||
    (!report && (!trial || verifier.result.exitCode !== (outcome === 'pass' ? 0 : 1))) ||
    (implementation && implementation.evalSpecDigest !== report?.evalReport?.evalSpecDigest)
  )
    throw new Error('Development report mismatch');
  const trajectory = readDevelopmentTrajectory(archive, producerId, { python });
  if (trajectory.status !== 'available')
    throw new Error(`Development ATIF unavailable (${trajectory.status})`);
  const payload = report?.evalReport;
  return {
    documentId: state.selected.id,
    atif: trajectory.atif.toString('utf8'),
    candidateDigest: ref.digest,
    nodeDigest: source.nodeDigest,
    memoryDigest: state.snapshot,
    evaluation: {
      reportDigest,
      hardPassed: outcome === 'pass',
      metrics: payload?.metrics ?? {},
      ...(payload && { evalSpecDigest: payload.evalSpecDigest }),
      ...(payload?.failureCategory && { failureCategory: payload.failureCategory }),
      ...(verifier.result.exitCode !== undefined && { exitCode: verifier.result.exitCode }),
    },
  };
}

/** JSON only. No archive handles, validation plan, release history or evaluator authority. */
export interface ReflectionContext {
  readonly scope: MemorySelection;
  readonly hypothesis: Hypothesis;
  readonly asset: { original: string; baseline: string; candidate: string };
  readonly trial: ReturnType<typeof developmentTrial> & { matchesBaseline: boolean };
  readonly history: readonly SourcedFeedback[];
}

export interface AdvisoryInput {
  readonly hypothesis: Hypothesis;
  readonly baseline: string;
  readonly proposed: string;
}

export interface Counterexample {
  readonly concern: string;
  readonly probe: string;
}

export interface ReflectionHost {
  readonly archive: RunArchive;
  readonly python: string;
  /** One ordinary owner Agent call. A bounded optimizer can implement the same port. */
  readonly propose: (input: ReflectionContext) => Promise<AssetChange>;
  readonly review?: (input: AdvisoryInput) => Promise<Counterexample | null>;
}

/** Optional semantic review can request a counterexample, never score or publish. */
export async function reviewSpecialization(
  input: AdvisoryInput,
  review: NonNullable<ReflectionHost['review']>,
) {
  try {
    const result = await review(structuredClone(input));
    if (result === null) return { status: 'clear' as const };
    if (
      fields(result, ['concern', 'probe']) &&
      validText(result.concern, 512) &&
      validText(result.probe, 512)
    )
      return { status: 'probe' as const, concern: result.concern, probe: result.probe };
  } catch {
    // Reviewer diagnostics are private and have no bearing on the experiment.
  }
  return { status: 'unavailable' as const };
}

export async function reflect(
  input: ReflectionRequest,
  state: ReflectionState,
  host: ReflectionHost,
) {
  const { hypothesis, target, original = '', candidate } = input;
  const { assets, history, scope, documentIds } = state;
  const { id, kind } = hypothesis.asset;
  const config = target.node.config;
  const base =
    kind === 'prompt'
      ? (config.promptRef as AssetRef)
      : (config.skills as readonly AssetRef[] | undefined)?.find(skill => skill.id === id);
  if (
    base
      ? base.id !== id || createHash('sha256').update(original).digest('hex') !== base.digest
      : original !== ''
  )
    throw new Error('Mismatched original reflection asset');
  if (kind === 'prompt' && !base) throw new Error('Missing original Prompt');
  const baseline = assets.find(asset => asset.id === id)?.text ?? original;
  const validate = (change: AssetChange) => {
    const updated = revise(target.node, assets, change, state.revision);
    if (!updated) throw new Error('Unchanged reflection asset');
    const checked = checkHypothesis(
      hypothesis,
      documentIds,
      target,
      change,
      updated,
      assets,
      original,
    );
    return { ...checked, text: updated.find(asset => asset.id === id)!.text };
  };
  const current = candidate ? validate(candidate).text : baseline;
  const trial = developmentTrial(host.archive, host.python, state);
  const matchesBaseline = trial.nodeDigest === digest(materialize(target.node, assets).node);
  const context: ReflectionContext = {
    scope,
    hypothesis,
    history,
    asset: { original, baseline, candidate: current },
    trial: { ...trial, matchesBaseline },
  };
  const change = normalizeJsonValue(await host.propose(structuredClone(context)));
  const { text, editBytes } = validate(change);
  const advisory = host.review
    ? await reviewSpecialization({ hypothesis, baseline, proposed: text }, host.review)
    : undefined;
  return { change, editBytes, ...(advisory && { advisory }) };
}
