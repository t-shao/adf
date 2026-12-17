import {
  type ArtifactRef,
  type Attempt,
  type CompiledEnvelope,
  canonicalJson,
  computeCanonicalDigest,
  type RunFactsProjection,
} from '@adf/kernel';

/** Shared identity predicate: applying it to a proposal never attests that its Attempt succeeded. */
export function evaluatorReportMatches(
  evaluator: Pick<Attempt, 'id' | 'runner' | 'bindings'> & {
    readonly compiledContext: CompiledEnvelope;
  },
  outputs: Readonly<Record<string, ArtifactRef>>,
  candidate: ArtifactRef,
  report: ArtifactRef,
): boolean {
  const evaluation = report.evalReport;
  const equal = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
  return Boolean(
    evaluation &&
      report.producerAttemptId === evaluator.id &&
      Object.values(outputs).some(output => equal(output, report)) &&
      evaluator.bindings.some(binding => equal(binding.ref, candidate)) &&
      equal(evaluation.candidatePointer, {
        id: candidate.id,
        version: candidate.version,
        digest: candidate.digest,
      }) &&
      evaluation.evaluator.envelopeDigest === evaluator.compiledContext.envelopeDigest &&
      equal(evaluator.runner, {
        id: evaluation.evaluator.id,
        version: evaluation.evaluator.version,
      }),
  );
}

/** Evidence from an existing Run history, not permission to manufacture or invoke an Attempt. */
export function findAttributedEvaluator(
  facts: RunFactsProjection,
  candidate: ArtifactRef,
  report: ArtifactRef,
  reportBody: string,
  permitFrame: (frameInstanceId: string) => boolean,
): Extract<Attempt, { status: 'succeeded' }> | undefined {
  const payload = report.evalReport;
  const evaluator =
    report.producerAttemptId !== null && Object.hasOwn(facts.attempts, report.producerAttemptId)
      ? facts.attempts[report.producerAttemptId]
      : undefined;
  if (
    !payload ||
    reportBody !== canonicalJson(payload) ||
    evaluator?.status !== 'succeeded' ||
    evaluator.runId !== facts.runId ||
    !permitFrame(evaluator.frameInstanceId) ||
    !evaluatorReportMatches(evaluator, evaluator.outputs, candidate, report)
  )
    return undefined;
  return evaluator;
}

export function evaluatorControlMatches(
  envelope: CompiledEnvelope | undefined,
  manifestDigest: string,
  permissionPolicyDigest: string,
): boolean {
  return Boolean(
    envelope &&
      (envelope.payload.config as Record<string, unknown> | undefined)?.evalSpecDigest ===
        manifestDigest &&
      computeCanonicalDigest(envelope.toolPermissions ?? {}) === permissionPolicyDigest,
  );
}

export function belongsToIteration(
  facts: RunFactsProjection,
  fromFrameId: string,
  expectedIterationFrameId: string,
): boolean {
  const visited = new Set<string>();
  let current: string | null = fromFrameId;
  while (current !== null && !visited.has(current)) {
    const frame: RunFactsProjection['frames'][string] | undefined = facts.frames[current];
    if (!frame) return false;
    if (frame.frameInstanceId === expectedIterationFrameId) return true;
    visited.add(current);
    current = frame.parentFrameId;
  }
  return false;
}
