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
import { MemoryHost, MemoryRun, withMemory } from '../src/host/index.js';
import { BlobStore } from '../src/storage/blob-store.js';
import {
  bugTriageWorkerOperations,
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

it('replays a legacy shell rejection without learning from an unknown exit code', async () => {
  const memory = {
    readOnly: false,
    strategyMetrics: [],
    manifest: { snapshots: {} },
    bind: (step: Parameters<MemoryRun['bind']>[0]) => step,
    assertOutput: vi.fn(),
    observe: vi.fn(),
  };
  const worker: WorkflowWorker = {
    executeStep: async () => ({
      attemptId: 'previous',
      envelopeDigest: computeCanonicalDigest('old'),
      outcome: 'reject',
      outputs: {},
    }),
    resolveIdentity: async id => ref(id),
    resolveArtifact: vi.fn(),
    recordIdentity: vi.fn(),
  };
  const verify = { ...normal, config: { nonZeroExitOutcome: 'reject' } };
  const operations = bugTriageWorkerOperations(
    worker,
    {
      reproduce: normal,
      diagnose: normal,
      fix: normal,
      verify,
    },
    { memory },
  );
  expect(
    await operations.verify({
      key: 'verify',
      candidate: 'fix',
      diagnosis: 'analysis',
      iteration: 1,
    }),
  ).toBe('reject');
  expect(memory.observe).not.toHaveBeenCalled();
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
    const worker: WorkflowWorker = {
      executeStep,
      resolveArtifact: async ({ id }) => (id === candidate.id ? candidate : src),
      resolveIdentity: async () => src,
      recordIdentity: async () => 'id',
    };
    const executor = compilerOptWorkerOperations(worker, blobs, {
      prepareBaseline: normal,
      generate: normal,
      evaluate: node,
      consumeWinner: normal,
    });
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

    const topics = ['reduction'];
    const owner = {
      project: 'test',
      directory: join(dir, 'project'),
      topics,
      strategyMetrics: ['unroll', 'striped', 'neon'],
      context: { includeStrategy: true as const, metrics: ['rows', 'width'] },
    };
    const generate = withMemory(
      {
        ...normal,
        outputs: { strategy: { kind: 'text' } },
        activationMode: 'explicit',
        runner: { id: 'codex', version: 1 },
      },
      { topics },
    );
    const scope = { workflow: 'compiler-opt', role: 'generate', topics };
    const request = { workflow: scope.workflow, runId: 'dev', roles: { generate } };
    const project = MemoryHost.open(owner);
    try {
      const memory = await project.freeze(request, blobs);
      const nodes = { prepareBaseline: normal, generate, evaluate: node, consumeWinner: normal };
      const memoryDigest = memory.manifest.snapshots.generate!;
      const evaluation = { ...args, candidate: { ...args.candidate, memoryDigest } };
      const missing = compilerOptWorkerOperations(worker, blobs, nodes, { memory });
      executeStep.mockClear();
      await expect(missing.evaluate(args)).rejects.toThrow(/different memory/);
      await expect(missing.evaluate(evaluation)).rejects.toThrow(/approved memory input/);
      expect(executeStep).not.toHaveBeenCalled();
      const bound = memory.bind({ key: 'first', role: 'generate', node: generate, inputs: {} });
      const committed = { ...candidate, parents: [bound.inputs.adfMemory!] };
      const proposal = vi.fn().mockResolvedValue('Try a vectorized tile');
      const boundWorker = { ...worker, proposal, resolveArtifact: async () => committed };
      const development = compilerOptWorkerOperations(boundWorker, blobs, nodes, { memory });
      const payload = {
        ...report.evalReport!,
        hardGatePassed: false,
        failureCategory: 'correctness_failed' as const,
        summary: 'RAW-LOG-DO-NOT-SHARE',
        metrics: {
          score: 0,
          unrelated: 33333333,
          rows: 32,
          'adf.strategy.unroll': 1,
          'adf.strategy.striped': 0,
          'adf.strategy.neon': 2,
          'adf.strategy.unapproved': 1,
        },
      };
      const failed = { ...report, evalReport: payload, digest: computeCanonicalDigest(payload) };
      const outcome = {
        attemptId: 'eval',
        envelopeDigest: evalEnvelope,
        outcome: 'fail',
        outputs: { report: failed },
      };
      executeStep.mockResolvedValueOnce({ ...outcome, outcome: 'pass' });
      await expect(development.evaluate(evaluation)).rejects.toThrow(/outcome mismatch/);
      expect(project.exportDevelopment(scope).documents).toHaveLength(0);
      expect(proposal).not.toHaveBeenCalled();
      executeStep.mockResolvedValue(outcome);
      await development.evaluate(evaluation);
      await development.evaluate(evaluation);
      const evidence = project.exportDevelopment(scope);
      expect(evidence.documents).toHaveLength(1);
      expect(evidence.documents[0]?.document.reportDigest).toBe(failed.digest);
      expect(evidence.documents[0]?.document.fact).toContain('correctness_failed');
      expect(proposal).toHaveBeenCalledWith(1, evaluation.candidate, generate);
      expect(evidence.documents[0]?.document.context).toEqual({
        proposal: 'Try a vectorized tile',
        metrics: { rows: 32 },
      });
      expect(evidence.documents[0]?.document.fact).not.toContain('vectorized tile');
      expect(evidence.documents[0]?.document.implementation).toEqual({
        strategies: ['unroll'],
        measurement: { hardPassed: false, metric: 'score', direction: 'maximize', value: 0 },
        candidateDigest: candidate.digest,
        evalSpecDigest,
        generatorEnvelopeDigest: generateEnvelope,
      });
      expect(JSON.stringify(evidence)).not.toMatch(
        /RAW-LOG|unrelated|33333333|unapproved|neon|striped/,
      );
      expect(memory.status().generate?.entries).toBe(0);
      const next = await project.freeze({ ...request, runId: 'next' }, blobs);
      expect(next.preview('generate')).toContain('correctness_failed');
      expect(next.preview('generate')).toContain('Verifier observed unroll');
      const frozen = new MemoryRun(owner, request, memory.manifest, blobs);
      const holdout = compilerOptWorkerOperations(boundWorker, blobs, nodes, { memory: frozen });
      executeStep.mockResolvedValueOnce({ ...outcome, outcome: 'pass', outputs: { report } });
      proposal.mockClear();
      await holdout.evaluate(evaluation);
      expect(proposal).not.toHaveBeenCalled();
      expect(project.exportDevelopment(scope)).toEqual(evidence);
    } finally {
      project.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
