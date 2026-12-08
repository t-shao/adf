import { canonicalJson, computeCanonicalDigest } from '@adf/kernel';
import type { VerifiedEvalManifest } from '@adf/plugin-sdk';
import type { BlobStore } from '../storage/blob-store.js';

export function verifyEvalManifest(blobs: BlobStore, digest: string): VerifiedEvalManifest {
  const bytes = blobs.read(digest);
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
    !['minimize', 'maximize'].includes(manifest.direction) ||
    typeof manifest.aggregation !== 'string'
  ) {
    throw new Error('Invalid frozen evaluation manifest');
  }
  for (const ref of [
    manifest.verifierDigest,
    manifest.testSetDigest,
    manifest.referenceOutputDigest,
  ]) {
    blobs.verify(ref);
  }
  return manifest;
}
