import { createHash } from 'node:crypto';
import { samePointer } from '../../worker/identity.js';
import type { ArchiveRef, RunArchive } from '../archive.js';
import type { MemoryObservation } from './evidence.js';
import { type FeedbackPolicy, sourceGrant, sourcePorts, validText } from './scope.js';

/** Transient capabilities supplied by a trusted workflow after its verdict.
 * Values name the producing attempt for each allowed output port. */
export interface ArchiveSelection {
  readonly archive: RunArchive;
  readonly candidate: ArchiveRef;
  readonly verification: { readonly attemptId: string; readonly envelopeDigest: string };
  readonly sources: Readonly<Record<string, string>>;
  /** The trusted workflow names a verifier output only after a definitive rejection. */
  readonly failurePort?: string;
}

export interface ArchiveMaterial extends ArchiveRef {
  readonly text: string;
  readonly counterexample?: string;
}

const maxBytes = 16 * 1024;

/** Verifiers opt in with one complete line. Never guess from a log or truncate an example. */
function failureExample(text: string): string | undefined {
  let line = text.split(/\r?\n/u, 1)[0];
  if (text.startsWith('{')) {
    try {
      const report = JSON.parse(text);
      if (report.hardGatePassed !== false || typeof report.summary !== 'string') return;
      line = report.summary;
    } catch {
      return;
    }
  }
  const example = line?.match(/^Counterexample: (.+)$/u)?.[1];
  if (validText(example, 256) && !/[\p{Cc}\p{Cs}]/u.test(example)) return example;
}

export function checkedMaterial(material: ArchiveMaterial) {
  const { attemptId, port, digest, text, counterexample } = material;
  sourcePorts([port]);
  if (
    !validText(attemptId, 160) ||
    !validText(text, maxBytes) ||
    (counterexample !== undefined && counterexample !== failureExample(text)) ||
    createHash('sha256').update(text).digest('hex') !== digest
  )
    throw new Error('Invalid archived material');
  return { attemptId, port, digest, text, ...(counterexample && { counterexample }) };
}

/** Only siblings of the validated candidate, its direct inputs and verifier outputs.
 * Never resolve a filesystem path, a free-form digest or an unrelated attempt. */
export function projectMaterials(
  policy: FeedbackPolicy,
  input: MemoryObservation,
  selection: ArchiveSelection,
): ArchiveMaterial[] {
  const { archive, candidate, verification, sources } = selection;
  const grant = sourceGrant(policy, input.workflow, input.role);
  const ports = sourcePorts(Object.keys(sources), grant?.ports ?? []);
  if (input.partition !== 'development' || input.attemptId !== verification.attemptId)
    throw new Error('Missing development verification');
  const verifier = archive.attempt(verification.attemptId);
  const producer = archive.attempt(candidate.attemptId);
  const artifact = producer.output(candidate.port);
  const reports = Object.values(verifier.result.outputs).filter(
    output => output.kind === 'eval-report',
  );
  if (
    !archive.consumed(verifier.attemptId, artifact) ||
    (reports.length && !reports.some(report => report.digest === input.reportDigest)) ||
    verifier.envelopeDigest !== verification.envelopeDigest ||
    artifact.digest !== candidate.digest
  )
    throw new Error('Mismatched archive selection');
  const materials: ArchiveMaterial[] = [];
  for (const port of ports) {
    const attemptId = sources[port]!;
    const attempt =
      attemptId === producer.attemptId
        ? producer
        : attemptId === verifier.attemptId
          ? verifier
          : archive.attempt(attemptId);
    const output = attempt.output(port);
    if (
      attemptId !== producer.attemptId &&
      attemptId !== verifier.attemptId &&
      (!artifact.parents.some(parent => samePointer(parent, output)) ||
        !archive.consumed(producer.attemptId, output))
    )
      throw new Error('Unrelated archive source');
    const text = attempt.text(port, maxBytes);
    if (!validText(text, maxBytes)) continue;
    const counterexample =
      grant?.includeCounterexample &&
      attemptId === verifier.attemptId &&
      port === selection.failurePort &&
      failureExample(text);
    materials.push(
      checkedMaterial({
        attemptId,
        port,
        digest: output.digest,
        text,
        ...(counterexample && { counterexample }),
      }),
    );
  }
  return materials;
}
