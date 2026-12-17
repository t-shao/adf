import type { KernelEvent } from '@adf/kernel';
import { readExperiment } from '../compare.js';
import { assetRefs } from '../compiler.js';
import { verifyEvalManifest } from '../execution/eval-manifest.js';
import type { BlobStore } from './blob-store.js';
import { eventArtifacts } from './event-artifacts.js';
import type { Pin } from './sqlite-store.js';

export function prepareBlobPins(
  blobs: BlobStore,
  runId: string,
  events: readonly KernelEvent[],
  experimentDigest?: string,
): Pin[] {
  const digests = new Set<string>();
  for (const event of events) {
    for (const ref of eventArtifacts(event)) {
      if (ref.kind !== 'git-ref') {
        digests.add(ref.digest);
      }
      if (ref.evalReport) {
        digests.add(ref.evalReport.evalSpecDigest);
        if (ref.evalReport.diagnosticsRef) {
          digests.add(ref.evalReport.diagnosticsRef.digest);
        }
      }
    }
    if (
      event.kind === 'RunInitialized' ||
      event.kind === 'RunInitializedLangGraphV1' ||
      event.kind === 'RunInitializedLangGraphBridgeV1' ||
      event.kind === 'RunInitializedLangGraphCallV1' ||
      event.kind === 'RunInitializedLangGraphLoopV1' ||
      event.kind === 'RunInitializedLangGraphForkV1' ||
      event.kind === 'RunInitializedLangGraphAttributedLoopV1' ||
      event.kind === 'RunInitializedLangGraphScoredForkV1'
    ) {
      for (const graph of Object.values(event.bundle.graphs)) {
        for (const node of Object.values(graph.nodes)) {
          const refs =
            node.kind === 'exec'
              ? assetRefs(node.config)
              : node.kind === 'gate' && node.checklistRef
                ? [node.checklistRef]
                : [];
          if (node.kind === 'exec' && node.runner.id === 'shell-evaluator') {
            const manifestDigest = String(node.config.evalSpecDigest);
            const manifest = verifyEvalManifest(blobs, manifestDigest);
            for (const digest of [
              manifestDigest,
              manifest.verifierDigest,
              manifest.testSetDigest,
              manifest.referenceOutputDigest,
            ]) {
              digests.add(digest);
            }
          }
          for (const ref of refs) {
            digests.add(ref.digest);
          }
        }
      }
    }
    if (
      event.kind === 'AttemptTransitioned' &&
      'compiledContext' in event &&
      event.compiledContext
    ) {
      const envelope = event.compiledContext;
      for (const ref of [
        ...(envelope.promptRef ? [envelope.promptRef] : []),
        ...(envelope.skills ?? []),
        ...(envelope.memories ?? []),
      ]) {
        digests.add(ref.digest);
      }
    }
  }
  if (experimentDigest !== undefined) {
    const spec = readExperiment(blobs, experimentDigest);
    const manifest = verifyEvalManifest(blobs, spec.evalSpecManifestDigest);
    for (const digest of [
      experimentDigest,
      ...(spec.proposalRef ? [spec.proposalRef.blobDigest] : []),
      spec.evalGateSpec.evalSpecDigest,
      spec.evalSpecManifestDigest,
      manifest.verifierDigest,
      manifest.testSetDigest,
      manifest.referenceOutputDigest,
    ]) {
      digests.add(digest);
    }
  }
  return [...digests].map(objectRef => {
    blobs.verify(objectRef);
    return { ownerKind: 'run', ownerId: runId, objectKind: 'blob', objectRef };
  });
}
