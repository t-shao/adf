import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest,
  type ExecStepNode,
} from '@adf/kernel';
import { expect, it, vi } from 'vitest';
import { BlobStore } from '../src/storage/blob-store.js';
import {
  compilerOptWorkerOperations,
  type WorkflowWorker,
} from '../src/workflow/worker-operations.js';

const normal: ExecStepNode = {
  kind: 'exec',
  runner: { id: 'shell-exec', version: 1 },
  config: {},
  inputs: {},
  outputs: {},
  outcomes: ['ok'],
};
const ref = (id: string, producerAttemptId: string | null = null): ArtifactRef => ({
  id,
  version: 1,
  digest: 'a'.repeat(64),
  kind: 'file',
  producerAttemptId,
  parents: [],
});

it('uses a real frozen manifest, refuses altered objectives and authenticates evaluator attribution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-worker-op-'));
  try {
    const blobs = new BlobStore(dir);
    const asset = (await blobs.putBytes(Buffer.from('fixture'))).digest;
    const evalSpecDigest = (
      await blobs.putBytes(
        Buffer.from(
          canonicalJson({
            verifierDigest: asset,
            testSetDigest: asset,
            referenceOutputDigest: asset,
            compilerArgs: [],
            toolchain: { version: 'fixture' },
            metric: 'score',
            direction: 'maximize',
            aggregation: 'mean',
          }),
        ),
      )
    ).digest;
    const node = {
      ...normal,
      runner: { id: 'shell-evaluator', version: 1 },
      config: {
        evalSpecDigest,
        candidatePort: 'candidate',
        reportOutputPort: 'report',
        passOutcome: 'pass',
        failOutcome: 'fail',
      },
    };
    const src = ref('source');
    const candidate = ref('candidate', 'generate');
    const candidatePointer = {
      id: candidate.id,
      version: candidate.version,
      digest: candidate.digest,
    };
    const evalEnvelope = 'b'.repeat(64);
    const generateEnvelope = 'c'.repeat(64);
    const raw: ArtifactRef = {
      ...ref('report', 'eval'),
      kind: 'eval-report',
      parents: [candidatePointer],
      evalReport: {
        candidatePointer,
        generatorEnvelopeDigest: generateEnvelope,
        evalSpecDigest,
        evaluator: { ...node.runner, envelopeDigest: evalEnvelope },
        hardGatePassed: true,
        metrics: { score: 10 },
      },
    };
    const report = { ...raw, digest: computeCanonicalDigest(raw.evalReport) };
    const executeStep = vi.fn<WorkflowWorker['executeStep']>(async () => ({
      attemptId: 'eval',
      envelopeDigest: evalEnvelope,
      outcome: 'pass',
      outputs: { report },
    }));
    const executor = compilerOptWorkerOperations(
      {
        executeStep,
        resolveArtifact: async ({ id }) => (id === candidate.id ? candidate : src),
        resolveIdentity: async () => src,
        recordIdentity: async () => 'id',
      },
      blobs,
      { prepareBaseline: normal, generate: normal, evaluate: node, consumeWinner: normal },
    );
    const spec = {
      runId: 'run',
      source: src,
      maxIterations: 1,
      evalSpecDigest,
      metric: 'score',
      direction: 'maximize' as const,
    };
    const args = {
      spec,
      operationKey: 'eval:1',
      iteration: 1,
      candidate: { ref: candidate, attemptId: 'generate', envelopeDigest: generateEnvelope },
    };
    await expect(
      executor.evaluate({ ...args, spec: { ...spec, metric: 'other' } }),
    ).rejects.toThrow(/objective/);
    expect(executeStep).not.toHaveBeenCalled();
    await expect(executor.evaluate(args)).resolves.toMatchObject({
      candidateAttemptId: 'generate',
      metrics: { score: 10 },
    });
    expect(executeStep).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'eval:1', inputs: { candidate } }),
    );
    executeStep.mockResolvedValueOnce({
      attemptId: 'eval',
      envelopeDigest: 'd'.repeat(64),
      outcome: 'pass',
      outputs: { report },
    });
    await expect(executor.evaluate(args)).rejects.toThrow(/provenance/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
