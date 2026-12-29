import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureEvaluation } from '@adf/experiment';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest,
  type ExecStepNode,
} from '@adf/kernel';
import { Annotation, END, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  advanceGraph,
  BlobStore,
  ExecutionDeclined,
  MemoryHost,
  MemoryRun,
  ReceiptStore,
  RoundReader,
  verifyEvalManifest,
  type WorkerPort,
  type WorkflowWorker,
  withGuidance,
  withMemory,
  workflowWorker,
} from '../src/host/index.js';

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

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-worker-op-'));
  const blobs = new BlobStore(dir);
  const receipts = new ReceiptStore(join(dir, 'receipts.sqlite'));
  onTestFinished(() => {
    receipts.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const executeStep = vi.fn<WorkerPort['executeStep']>();
  const runner: WorkerPort = {
    executeStep,
    previewEnvelopeDigest: vi.fn(() => computeCanonicalDigest('envelope')),
    queryStep: vi.fn(),
    recoverStep: vi.fn(),
    queryRun: vi.fn(),
    cancelRun: vi.fn(),
  };
  const manifestDigest = computeCanonicalDigest('manifest');
  const worker: WorkflowWorker = workflowWorker(runner, receipts, blobs, 'run', manifestDigest);
  return { dir, blobs, receipts, runner, executeStep, worker, manifestDigest };
}

it('keeps a legacy rejection unclassified and releases the execution slot after a failure', async () => {
  const { worker, executeStep } = fixture();
  const step = { key: 'verify', role: 'verify', node: normal, inputs: {} };
  const legacy = {
    attemptId: 'previous',
    envelopeDigest: computeCanonicalDigest('old'),
    outcome: 'reject',
    outputs: {},
  };
  executeStep.mockResolvedValueOnce(legacy);
  expect(await worker.executeStep(step)).toStrictEqual(legacy);
  const order: string[] = [];
  executeStep
    .mockImplementationOnce(async () => {
      order.push('start');
      await Promise.resolve();
      order.push('failed');
      throw new Error('lost response');
    })
    .mockImplementationOnce(async () => {
      order.push('next');
      return legacy;
    });
  const first = worker.executeStep({ ...step, key: 'first' });
  const next = worker.executeStep({ ...step, key: 'next' });
  await expect(first).rejects.toThrow('lost response');
  await expect(next).resolves.toEqual(legacy);
  expect(order).toEqual(['start', 'failed', 'next']);
});

it('records an owner rejection across graph restarts without dispatching the agent', async () => {
  const { worker, blobs, receipts, manifestDigest, executeStep } = fixture();
  const prompt = await blobs.putBytes(Buffer.from('Draft a response'));
  const node = {
    ...normal,
    runner: { id: 'codex', version: 1 },
    config: { promptRef: { digest: prompt.digest }, executable: 'codex', sandbox: true },
  };
  const session = { runId: 'run', receipts, manifestDigest, recursionLimit: 8 };
  const checkpointer = new MemorySaver();
  const state = Annotation.Root({ outcome: Annotation<string>() });
  const initial = vi.fn(() => ({ outcome: 'pending' }));
  function graph() {
    return new StateGraph(state)
      .addNode('write', async () => {
        try {
          await worker.executeStep({ key: 'write', role: 'author', node, inputs: {} });
          return { outcome: 'completed' };
        } catch (error) {
          if (!(error instanceof ExecutionDeclined)) throw error;
          return { outcome: 'rejected' };
        }
      })
      .addEdge(START, 'write')
      .addEdge('write', END)
      .compile({ checkpointer });
  }
  const { gate } = await advanceGraph(graph(), session, { action: 'run' }, initial);
  expect(gate?.value).toMatchObject({ step: 'author', prompt: 'Draft a response' });
  if (!gate?.id) throw new Error('Missing approval');
  const decision = { action: 'decide', approval: gate.id, decision: 'reject' } as const;
  const result = await advanceGraph(graph(), session, decision, initial);
  expect(result.snapshot.values.outcome).toBe('rejected');
  expect(result.snapshot.next).toEqual([]);
  await expect(advanceGraph(graph(), session, decision, initial)).rejects.toThrow(/Stale/);
  const replay = await advanceGraph(graph(), session, { action: 'resume' }, initial);
  expect(replay.snapshot.config).toEqual(result.snapshot.config);
  expect(initial).toHaveBeenCalledOnce();
  expect(executeStep).not.toHaveBeenCalled();
});

it('binds guidance once per attempt and rejects reserved ports and unsupported runners', async () => {
  const { blobs, receipts, runner, executeStep, manifestDigest } = fixture();
  const agent = { ...normal, runner: { id: 'codex', version: 1 } };
  const node = withGuidance(agent);
  expect(node.inputs.adfGuidance).toEqual({ kind: 'json', required: false });
  expect(node.config.stdinInputs).toEqual(['adfGuidance']);
  expect(agent.inputs).toEqual({});
  expect(() => withGuidance(normal)).toThrow(/guidance/);
  expect(() => withGuidance(node)).toThrow(/guidance/);
  expect(() => withGuidance({ ...agent, config: { stdinInputs: ['source'] } })).toThrow(/guidance/);
  const guidance = receipts.guidance('run', ['author'], true);
  const worker = workflowWorker(runner, receipts, blobs, 'run', manifestDigest, undefined, {
    inputs: [],
    autonomous: ['author'],
    guidance,
    check: vi.fn(),
  });
  const step = { key: 'write', role: 'author', node, inputs: {} };
  executeStep.mockResolvedValue({
    attemptId: 'write',
    envelopeDigest: manifestDigest,
    outcome: 'ok',
    outputs: {},
  });
  guidance.send({ key: 'first', text: 'Check limits' });
  await worker.executeStep(step);
  guidance.send({ key: 'second', text: 'Check bounds' });
  await worker.executeStep(step);
  await worker.executeStep({ ...step, key: 'next' });
  const inputs = executeStep.mock.calls.map(([call]) => call.inputs.adfGuidance!);
  expect(inputs[1]).toEqual(inputs[0]);
  expect(inputs[2]).not.toEqual(inputs[0]);
  expect(blobs.read(inputs[0]!.digest, 4096).toString()).toContain('Check limits');
  expect(blobs.read(inputs[2]!.digest, 4096).toString()).not.toContain('Check limits');
});

it('resolves only indexed descriptors and fences status and round reads to the same run', async () => {
  const { worker, blobs, receipts, manifestDigest } = fixture();
  const artifact = ref('source');
  const identity = await worker.recordIdentity(artifact);
  expect(await worker.recordIdentity(artifact)).toBe(identity);
  const status = workflowWorker(undefined, receipts, blobs, 'run', manifestDigest);
  expect(await status.resolveIdentity(identity)).toEqual(artifact);
  expect(await status.resolveArtifact(artifact)).toEqual(artifact);
  await expect(status.resolveArtifact({ ...artifact, id: 'other' })).rejects.toThrow(/Unknown/);
  const forged = await blobs.putBytes(
    Buffer.from(canonicalJson({ ...artifact, producerAttemptId: 'other' })),
  );
  await expect(status.resolveIdentity(forged.digest)).rejects.toThrow(/descriptor/);
  await expect(
    status.executeStep({ key: 'read', role: 'read', node: normal, inputs: {} }),
  ).rejects.toThrow(/Status/);
  expect(() => new RoundReader('other', status, receipts, blobs)).toThrow(/committed evidence/);
  expect(() => new RoundReader('run', status, receipts, blobs)).not.toThrow();
});

it('uses a frozen manifest and authenticates evaluator attribution', async () => {
  const { dir, blobs, worker, executeStep, manifestDigest } = fixture();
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
  await worker.recordIdentity(candidate);
  executeStep.mockResolvedValue({
    attemptId: 'eval',
    envelopeDigest: evalEnvelope,
    outcome: 'pass',
    outputs: { report },
  });
  const manifest = verifyEvalManifest(blobs, evalSpecDigest);
  expect(manifest).toMatchObject({ metric: 'score', direction: 'maximize' });
  const input = { ref: candidate, attemptId: 'generate', envelopeDigest: generateEnvelope };
  const receipt = await worker.executeStep({
    key: 'eval:1',
    role: 'evaluate',
    node,
    inputs: { candidate: await worker.resolveArtifact(candidate) },
  });
  expect(executeStep).toHaveBeenCalledWith(
    expect.objectContaining({ key: 'eval:1', inputs: { candidate }, runId: 'run', manifestDigest }),
  );
  const evaluator = { ...node.runner, envelopeDigest: receipt.envelopeDigest };
  const evidence = captureEvaluation(
    input,
    evalSpecDigest,
    { attemptId: receipt.attemptId, evaluator },
    receipt.outputs.report!,
  );
  expect(evidence).toMatchObject({ candidateAttemptId: 'generate', metrics: { score: 10 } });
  expect(() =>
    captureEvaluation(
      input,
      evalSpecDigest,
      {
        attemptId: receipt.attemptId,
        evaluator: { ...evaluator, envelopeDigest: 'd'.repeat(64) },
      },
      report,
    ),
  ).toThrow(/provenance/);
  expect(() =>
    captureEvaluation(input, 'd'.repeat(64), { attemptId: receipt.attemptId, evaluator }, report),
  ).toThrow(/provenance/);

  const topics = ['reduction'];
  const owner = {
    project: 'test',
    directory: join(dir, 'project'),
    topics,
    sources: [
      {
        workflow: 'custom',
        role: 'generate',
        ports: ['candidate'],
        includeEvaluation: true as const,
      },
    ],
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
  const scope = { workflow: 'custom', role: 'generate', topics };
  const request = { workflow: scope.workflow, runId: 'dev', roles: { generate } };
  const project = MemoryHost.open(owner);
  try {
    const memory = await project.freeze(request, blobs);
    const bound = memory.bind({ key: 'first', role: 'generate', node: generate, inputs: {} });
    expect(() => memory.assertOutput('generate', candidate)).toThrow(/approved memory input/);
    const committed = { ...candidate, parents: [bound.inputs.adfMemory!] };
    memory.assertOutput('generate', committed);
    expect(memory.evaluationPolicy('generate')).toEqual({
      strategyMetrics: ['neon', 'striped', 'unroll'],
      context: { includeStrategy: true, metrics: ['rows', 'width'] },
    });
    const feedback = {
      attemptId: evidence.attemptId,
      reportDigest: evidence.ref.digest,
      evalSpecDigest,
      summary: 'Measured',
      fact: 'Score was 10.',
      context: { metrics: { rows: 32 } },
    };
    await expect(
      memory.observe('generate', {
        ...feedback,
        context: { metrics: { rows: 32, unrelated: 33333333 } },
      }),
    ).rejects.toThrow(/metrics/);
    expect(project.exportDevelopment(scope).documents).toHaveLength(0);
    await memory.observe('generate', feedback);
    await memory.observe('generate', feedback);
    const exported = project.exportDevelopment(scope);
    expect(exported.documents).toHaveLength(1);
    expect(exported.documents[0]?.document.context).toEqual(feedback.context);
    expect(JSON.stringify(exported)).not.toContain('33333333');
    expect(memory.status().generate?.entries).toBe(0);
    const next = await project.freeze({ ...request, runId: 'next' }, blobs);
    expect(next.preview('generate')).toContain('Measured');
    const frozen = new MemoryRun(owner, request, memory.manifest, blobs);
    expect(frozen.readOnly).toBe(true);
    await frozen.observe('generate', {
      ...feedback,
      reportDigest: computeCanonicalDigest('holdout'),
    });
    expect(project.exportDevelopment(scope)).toEqual(exported);
  } finally {
    project.close();
  }
});
