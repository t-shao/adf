import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ArtifactRef, canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import {
  type BlobStore,
  MemoryHost,
  type MemoryRun,
  type ReceiptStore,
  type TaskRequest,
  type workflowWorker,
} from '@adf/runtime/host';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished, vi } from 'vitest';
import { commandNode, executeCli, generatorNode, type RegisteredWorkflow } from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';

// Deterministic in-memory generator port only. No Agent process, credential or OS evidence.
// The CLI, approval, StateGraph, command checker, frozen catalog and both stores are real.
vi.mock('@adf/runtime/host', async importOriginal => {
  const actual = await importOriginal<typeof import('@adf/runtime/host')>();
  return {
    ...actual,
    workflowWorker(...args: Parameters<typeof workflowWorker>) {
      const [runner, receipts, blobs, , , memory] = args;
      if (runner && memory) {
        const execute = runner.executeStep.bind(runner);
        runner.previewEnvelopeDigest = request => digest(request.inputs);
        runner.executeStep = request =>
          request.role === 'export'
            ? syntheticExport(request, memory, blobs, receipts)
            : execute(request);
      }
      return actual.workflowWorker(...args);
    },
  };
});

const topics = ['stock'];
async function syntheticExport(
  request: TaskRequest,
  memory: MemoryRun,
  blobs: BlobStore,
  receipts: ReceiptStore,
) {
  const { runId, role, node, inputs, manifestDigest } = request;
  const envelopeDigest = digest(inputs);
  expect(request.expectedEnvelopeDigest).toBe(envelopeDigest);
  const bindings = Object.entries(inputs).map(([consumerPort, ref]) => ({ consumerPort, ref }));
  memory.authorize(role, bindings, { topics });
  const session = memory.session(role, () => {});
  const learned = session.ids.some(id => session.recall(id)?.includes('preserve leading zeros'));
  const content = learned ? 'SKU=001' : 'SKU=1';
  const key = digest(['adf.task/v1', runId, request.key]);
  const attemptId = `attempt-${key}`;
  const binding = { key, inputDigest: digest(request), manifestDigest };
  const context = { role, nodeDigest: digest(node), manifestDigest, envelopeDigest, inputs };
  const descriptor = await blobs.putBytes(Buffer.from(canonicalJson(context)));
  receipts.claimProcess(binding, {
    runId,
    attemptId,
    intentId: key,
    envelopeDigest,
    runner: node.runner,
    contextDigest: descriptor.digest,
  });
  const row = receipts.execution(runId, attemptId)!;
  receipts.launch(runId, attemptId, {
    pid: 1,
    pgid: 1,
    startTime: 'synthetic',
    lockPath: 'synthetic',
    launchToken: row.launch_token,
  });
  const candidate: ArtifactRef = {
    id: 'exported',
    version: 1,
    producerAttemptId: attemptId,
    kind: 'file',
    digest: (await blobs.putBytes(Buffer.from(content))).digest,
    parents: Object.values(inputs).map(({ id, version, digest }) => ({ id, version, digest })),
  };
  const outputs = { candidate };
  const result = { status: 'succeeded' as const, outcome: 'ok', outputs };
  receipts.finishProcess(binding, row, result);
  return { attemptId, envelopeDigest, outcome: 'ok', outputs };
}

const state = Annotation.Root({ source: Annotation<ArtifactRef>(), passed: Annotation<boolean>() });
const check = commandNode(
  { executable: '/bin/grep', args: ['-qx', 'SKU=001', '{{input.candidate}}'] },
  'check',
  'candidate',
);
const candidate = { role: 'export', key: 'export/1', port: 'candidate' };
const verification = { role: 'check', key: 'check/1' };

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-stock-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const owner = { project: 'warehouse', directory: join(root, 'project'), topics };
  const executable = realpathSync('/bin/true');
  const makeNode = (assets: TemplateAssets) =>
    generatorNode(
      { runner: 'codex', executable, prompt: 'Export the SKU.', memory: { topics } },
      'export',
      'source',
      'candidate',
      assets,
    );
  const node = makeNode(new TemplateAssets({}));
  const policy = join(root, 'policy.json');
  writeFileSync(
    policy,
    JSON.stringify({
      trustedExecution: [node, check].map(entry => ({
        runner: entry.runner,
        nodeDigest: digest(entry),
      })),
      debugCredentials: { codex: { OPENAI_API_KEY: 'synthetic-noncredential' } },
      memory: owner,
    }),
  );
  const config = join(root, 'export.yaml');
  const options = {
    wrongInput: false,
    wrongVerdict: false,
    failBeforeWrite: false,
    explanation: 'Treat SKU as a string and preserve leading zeros.',
    units: 'text',
  };
  const definition: RegisteredWorkflow = {
    id: 'sku-export',
    revision: 'v1',
    bind: (_parameters, assets) => ({ export: makeNode(assets), check }),
    evaluation: () => ({ roles: ['check'], conditions: { units: options.units } }),
    graph(operations) {
      return new StateGraph(state)
        .addNode('transfer', async ({ source }) => {
          const written = await operations.execute({
            role: candidate.role,
            key: candidate.key,
            inputs: { source },
          });
          const measured = await operations.execute({
            ...verification,
            inputs: { candidate: options.wrongInput ? source : written.outputs.candidate! },
          });
          return { passed: measured.outcome === 'pass' };
        })
        .addEdge(START, 'transfer')
        .addEdge('transfer', END);
    },
    complete(values) {
      if (options.failBeforeWrite) throw new Error('synthetic interruption');
      const feedback = {
        candidate,
        verification,
        summary: 'Stock code formatting',
        fact: options.explanation,
      };
      return Boolean(values.passed) !== options.wrongVerdict
        ? { status: 'verified', outputs: [candidate], feedback }
        : { status: 'rejected', feedback };
    },
  };
  writeFileSync(
    config,
    JSON.stringify({
      template: definition.id,
      revision: definition.revision,
      input: { text: 'record:001' },
      budget: { maxIterations: 1 },
    }),
  );
  async function invoke(name: string, action: string, approval?: string) {
    const args = [
      action,
      '--data-dir',
      join(root, name),
      '--policy',
      policy,
      '--runner-executable',
      `codex=${executable}`,
    ];
    if (action === 'run') args.push('--config', config);
    if (approval) args.push('--approval', approval, '--outcome', 'approve');
    const lines: string[] = [];
    const stream = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      lines.push(chunk.toString());
      return true;
    });
    try {
      expect(await executeCli(args, { workflows: [definition] })).toBe(0);
      return JSON.parse(lines.join('')) as {
        status: string;
        approval?: { id: string };
        outputs?: { digest: string }[];
      };
    } finally {
      stream.mockRestore();
    }
  }
  async function start(name: string) {
    const initial = await invoke(name, 'run');
    expect(initial.status).toBe('waiting_approval');
    return invoke(name, 'decide', initial.approval!.id);
  }
  function history(name: string) {
    const { memory } = JSON.parse(readFileSync(join(root, name, 'workflow-manifest.json'), 'utf8'));
    const project = MemoryHost.view(owner);
    try {
      return project.rsi.developmentHistory({
        workflow: definition.id,
        role: 'export',
        topics,
        contractDigest: memory.contractDigest,
      });
    } finally {
      project.close();
    }
  }
  return { start, invoke, history, options };
}

it('binds an external Agent, writes only verified feedback and recalls on the next CLI run', async () => {
  const { start, invoke, history, options } = setup();
  expect((await start('first')).status).toBe('rejected');
  const first = history('first');
  expect(first).toMatchObject([
    { document: { partition: 'development', trial: { outcome: 'reject' } } },
  ]);
  expect((await invoke('first', 'resume')).status).toBe('rejected');
  expect(history('first')).toEqual(first);
  options.explanation = 'A conflicting re-interpretation';
  expect((await invoke('first', 'status')).status).toBe('rejected');
  await expect(invoke('first', 'resume')).rejects.toThrow(/Conflicting feedback/);
  expect(history('first')).toEqual(first);
  expect((await start('next')).status).toBe('verified');
  expect(history('next').map(entry => entry.document.trial?.outcome)).toEqual(['pass', 'reject']);
  options.units = 'bytes';
  expect((await start('changed')).status).toBe('rejected');
  expect(history('changed')).toHaveLength(1);
  expect(history('first')).toHaveLength(2);
}, 20_000);

it('recovers a finished graph before feedback without writing on inspection', async () => {
  const { start, invoke, history, options } = setup();
  options.failBeforeWrite = true;
  await expect(start('interrupted')).rejects.toThrow(/synthetic interruption/);
  options.failBeforeWrite = false;
  await invoke('interrupted', 'status');
  expect(history('interrupted')).toEqual([]);
  await invoke('interrupted', 'resume');
  await invoke('interrupted', 'resume');
  expect(history('interrupted')).toHaveLength(1);
});

it.each(['wrongInput', 'wrongVerdict'] as const)(
  'rejects unmatched verification %s',
  async field => {
    const { start, history, options } = setup();
    options[field] = true;
    await expect(start('invalid')).rejects.toThrow(/matching verdict/);
    expect(history('invalid')).toEqual([]);
  },
);
