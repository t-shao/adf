import { computeCanonicalDigest, isPlainObject } from './digest.js';
import type {
  ArtifactPointer,
  ArtifactRef,
  AssetRef,
  Binding,
  CompiledEnvelope,
  NodeDef,
  PortSpec,
  RunFactsProjection,
} from './types.js';
export const cmp = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
export const own = <T>(sourceRecord: Readonly<Record<string, T>>, key: string): T | undefined =>
  typeof key === 'string' && Object.hasOwn(sourceRecord, key) ? sourceRecord[key] : undefined;
export const entries = <T>(sourceRecord: Readonly<Record<string, T>>) =>
  Object.entries(sourceRecord).sort(([left], [right]) => cmp(left, right));
export const record = <T>(pairs: Iterable<readonly [string, T]> = []): Record<string, T> =>
  Object.fromEntries(pairs);
export const samePointer = (left: ArtifactPointer, right: ArtifactPointer) =>
  left.id === right.id && left.version === right.version && left.digest === right.digest;
export const compatible = (actual: PortSpec, expected: PortSpec) =>
  actual.kind === expected.kind &&
  (expected.schemaRef === undefined || actual.schemaRef === expected.schemaRef);
export const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
export const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
export const pointer = (pointer: ArtifactPointer) =>
  isPlainObject(pointer) &&
  nonempty(pointer.id) &&
  positive(pointer.version) &&
  nonempty(pointer.digest);
export function validArtifact(ref: ArtifactRef): boolean {
  if (
    !ref ||
    !pointer(ref) ||
    !['text', 'json', 'file', 'git-ref', 'eval-report'].includes(ref.kind) ||
    (ref.producerAttemptId !== null && !nonempty(ref.producerAttemptId)) ||
    !Array.isArray(ref.parents) ||
    !ref.parents.every(pointer)
  ) {
    return false;
  }
  if (
    (ref.schemaRef !== undefined && !nonempty(ref.schemaRef)) ||
    (ref.meta !== undefined && !isPlainObject(ref.meta))
  ) {
    return false;
  }
  if (
    ref.kind === 'git-ref' &&
    (!ref.gitRef ||
      !nonempty(ref.gitRef.repoId) ||
      !nonempty(ref.gitRef.baseCommit) ||
      !nonempty(ref.gitRef.headCommit))
  ) {
    return false;
  }
  if (ref.kind === 'eval-report') {
    const reportPayload = ref.evalReport;
    if (
      !reportPayload ||
      !isPlainObject(reportPayload) ||
      !pointer(reportPayload.candidatePointer) ||
      !nonempty(reportPayload.evalSpecDigest) ||
      !nonempty(reportPayload.generatorEnvelopeDigest) ||
      !reportPayload.evaluator ||
      !isPlainObject(reportPayload.evaluator) ||
      !nonempty(reportPayload.evaluator.id) ||
      !positive(reportPayload.evaluator.version) ||
      !nonempty(reportPayload.evaluator.envelopeDigest) ||
      typeof reportPayload.hardGatePassed !== 'boolean' ||
      !isPlainObject(reportPayload.metrics) ||
      !Object.values(reportPayload.metrics).every(Number.isFinite) ||
      (reportPayload.diagnosticsRef !== undefined && !pointer(reportPayload.diagnosticsRef)) ||
      (reportPayload.failureCategory !== undefined &&
        !['candidate_compile_error', 'correctness_failed', 'timeout', 'other'].includes(
          reportPayload.failureCategory,
        )) ||
      (reportPayload.summary !== undefined && typeof reportPayload.summary !== 'string')
    ) {
      return false;
    }
  }
  try {
    computeCanonicalDigest(ref);
    return true;
  } catch {
    return false;
  }
}
export function validAssetRef(value: unknown): value is AssetRef {
  return (
    isPlainObject(value) &&
    nonempty(value.id) &&
    positive(value.version) &&
    nonempty(value.digest) &&
    (value.kind === undefined ||
      ['prompt', 'skill', 'memory', 'checklist', 'policy'].includes(value.kind as string))
  );
}

export function validCompiledEnvelope(value: unknown): value is CompiledEnvelope {
  if (
    !isPlainObject(value) ||
    !isPlainObject(value.plugin) ||
    !nonempty(value.plugin.id) ||
    !positive(value.plugin.version) ||
    !nonempty(value.envelopeDigest) ||
    !isPlainObject(value.payload)
  ) {
    return false;
  }

  if (value.instructions !== undefined && typeof value.instructions !== 'string') {
    return false;
  }
  if (value.promptRef !== undefined && !validAssetRef(value.promptRef)) {
    return false;
  }
  if (
    value.skills !== undefined &&
    (!Array.isArray(value.skills) ||
      !value.skills.every(
        skill =>
          validAssetRef(skill) &&
          'mode' in skill &&
          (skill.mode === 'required' || skill.mode === 'optional'),
      ))
  ) {
    return false;
  }
  if (
    value.memories !== undefined &&
    (!Array.isArray(value.memories) || !value.memories.every(validAssetRef))
  ) {
    return false;
  }
  if (
    value.lateBoundNotes !== undefined &&
    (!Array.isArray(value.lateBoundNotes) ||
      !value.lateBoundNotes.every(note => typeof note === 'string'))
  ) {
    return false;
  }
  if (value.workspaceSpec !== undefined && !isPlainObject(value.workspaceSpec)) {
    return false;
  }
  if (value.toolPermissions !== undefined && !isPlainObject(value.toolPermissions)) {
    return false;
  }

  return (
    Array.isArray(value.inputs) &&
    value.inputs.every(
      binding =>
        isPlainObject(binding) &&
        nonempty(binding.consumerPort) &&
        validArtifact(binding.ref as ArtifactRef),
    )
  );
}

export function computeBindingDigest(
  bindings: readonly Binding[],
  checklistRef?: AssetRef,
): string {
  return computeCanonicalDigest({
    bindings: [...bindings].sort((left, right) => cmp(left.consumerPort, right.consumerPort)),
    checklistRef,
  });
}
export function computeEnvelopeDigest(envelope: Omit<CompiledEnvelope, 'envelopeDigest'>): string {
  const { envelopeDigest: _digest, ...rest } = envelope as CompiledEnvelope;
  return computeCanonicalDigest(rest);
}
export function effectiveArtifacts(
  facts: RunFactsProjection,
  frameId: string,
): Record<string, ArtifactRef> {
  const frame = facts.frames[frameId]!;
  const effective = new Map(entries(frame.inputBindings));
  for (const id of frame.completedNodeOrder) {
    for (const [port, ref] of entries(facts.activations[id]!.producedArtifacts)) {
      effective.set(port, ref);
    }
  }
  return record(effective);
}
export function semanticDigest(node: NodeDef): string {
  if (node.kind === 'call') {
    const { graphDigest: _, ...rest } = node;
    return computeCanonicalDigest(rest);
  }
  if (node.kind === 'loop') {
    const { bodyGraphDigest: _, ...rest } = node;
    return computeCanonicalDigest(rest);
  }
  return computeCanonicalDigest(node);
}
