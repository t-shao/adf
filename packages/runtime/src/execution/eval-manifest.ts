import { canonicalJson, computeCanonicalDigest } from '@adf/kernel';
import type { VerifiedEvalManifest } from '@adf/plugin-sdk';
import type { BlobStore } from '../storage/blob-store.js';

export function parseEvalManifest(bytes: Buffer, digest: string): VerifiedEvalManifest {
  const manifest = JSON.parse(bytes.toString('utf8')) as VerifiedEvalManifest;
  if (
    canonicalJson(manifest) !== bytes.toString('utf8') ||
    computeCanonicalDigest(manifest) !== digest ||
    !manifest ||
    typeof manifest.verifierDigest !== 'string' ||
    typeof manifest.testSetDigest !== 'string' ||
    typeof manifest.referenceOutputDigest !== 'string' ||
    !Array.isArray(manifest.compilerArgs) ||
    !manifest.compilerArgs.every(value => typeof value === 'string') ||
    !manifest.toolchain ||
    typeof manifest.toolchain !== 'object' ||
    Array.isArray(manifest.toolchain) ||
    typeof manifest.toolchain.version !== 'string' ||
    !manifest.toolchain.version.trim() ||
    !Object.values(manifest.toolchain).every(value => typeof value === 'string') ||
    typeof manifest.metric !== 'string' ||
    !manifest.metric.trim() ||
    !['minimize', 'maximize'].includes(manifest.direction) ||
    typeof manifest.aggregation !== 'string' ||
    (manifest.verifiedBaselines !== undefined &&
      (!Array.isArray(manifest.verifiedBaselines) ||
        !manifest.verifiedBaselines.every(
          entry =>
            entry &&
            typeof entry === 'object' &&
            typeof entry.candidateDigest === 'string' &&
            /^[0-9a-f]{64}$/.test(entry.candidateDigest) &&
            typeof entry.generatorEnvelopeDigest === 'string' &&
            /^[0-9a-f]{64}$/.test(entry.generatorEnvelopeDigest) &&
            typeof entry.source === 'string' &&
            entry.source.trim().length > 0,
        )))
  ) {
    throw new Error('Invalid frozen evaluation manifest');
  }
  return manifest;
}

export function verifyEvalManifest(blobs: BlobStore, digest: string): VerifiedEvalManifest {
  const manifest = parseEvalManifest(blobs.read(digest), digest);
  for (const ref of [
    manifest.verifierDigest,
    manifest.testSetDigest,
    manifest.referenceOutputDigest,
  ]) {
    blobs.verify(ref);
  }
  return manifest;
}
