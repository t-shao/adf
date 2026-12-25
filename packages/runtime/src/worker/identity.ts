import {
  type ArtifactPointer,
  type ArtifactRef,
  type Binding,
  canonicalJson,
  computeCanonicalDigest,
} from '@adf/kernel';
import type { BlobStore } from '../storage/blob-store.js';

export function taskIdentity(runId: string, operation: string) {
  const key = computeCanonicalDigest(['adf.task/v1', runId, operation]);
  return { key, attemptId: `attempt-${key}` };
}

/** Content-addressed input index. The task and process receipts remain authoritative. */
export interface ArchivedContext {
  readonly role: string;
  readonly trajectory?: {
    readonly partition: 'development';
    readonly agentVersion: string;
    readonly requestedModel?: string;
  };
  readonly manifestDigest: string;
  readonly nodeDigest: string;
  readonly envelopeDigest: string;
  readonly inputs: Readonly<
    Record<string, ArtifactPointer & { readonly producerAttemptId: string | null }>
  >;
}

export function attemptInputs(bindings: readonly Binding[]): ArchivedContext['inputs'] {
  return Object.fromEntries(
    bindings.map(({ consumerPort, ref }) => [
      consumerPort,
      {
        id: ref.id,
        version: ref.version,
        digest: ref.digest,
        producerAttemptId: ref.producerAttemptId,
      },
    ]),
  );
}

export function pointerKey(ref: ArtifactPointer): string {
  return computeCanonicalDigest([ref.id, ref.version, ref.digest]);
}

export function samePointer(left: ArtifactPointer, right: ArtifactPointer) {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}

export async function describeArtifact(blobs: BlobStore, artifact: ArtifactRef) {
  const { digest } = await blobs.putBytes(Buffer.from(canonicalJson(artifact)));
  return { pointer: pointerKey(artifact), descriptor: digest };
}
