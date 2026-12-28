import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ArtifactRef,
  type AssetRef,
  canonicalJson,
  computeCanonicalDigest as digest,
} from '@adf/kernel';
import {
  BlobStore,
  evaluationNode,
  evaluationRunner,
  loadHostPolicy,
  MemoryHost,
  MemoryRun,
  type ReceiptStore,
  type ReflectionContext,
  type Revision,
  RoundReader,
  type RunArchive,
  type TaskRequest,
  type workflowWorker,
} from '@adf/runtime/host';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runOptimizer } from '../../../benchmarks/gepa-compiler-prompt/bridge.mjs';
import {
  commandNode,
  copyNode,
  executeCli,
  generatorNode,
  type LocalTrial,
  prepareLocalTrials,
  type RegisteredWorkflow,
  type ValidationPlan,
  type WorkflowFeedback,
  withCliArchive,
} from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { Workbench } from '../src/web/workbench.js';
import { executeRegistered } from '../src/workflows/execution.js';
import { WorkflowRegistry } from '../src/workflows/registry.js';
import { Workspace } from '../src/workspace.js';
import { prepareShadowReplay } from './fixtures/shadow.js';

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
          ['export', 'diagnose'].includes(request.role)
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
  const source = blobs.read(inputs.source!.digest).toString();
  const prompt = blobs.read((node.config.promptRef as AssetRef).digest).toString();
  const content = transfer(source, prompt, learned);
  const key = digest(['adf.task/v1', runId, request.key]);
  const attemptId = `attempt-${key}`;
  const binding = { key, inputDigest: digest(request), manifestDigest };
  const existing = receipts.readTask(binding);
  if (existing?.state === 'completed') {
    return {
      attemptId,
      envelopeDigest,
      ...(existing.result as { outcome: string; outputs: Record<string, ArtifactRef> }),
    };
  }
  const context = {
    role,
    ...(node.config.trajectory === 'development' && {
      trajectory: {
        partition: 'development',
        agentVersion: 'fixture',
        requestedModel: 'synthetic',
      },
    }),
    nodeDigest: digest(node),
    manifestDigest,
    envelopeDigest,
    inputs: Object.fromEntries(
      bindings.map(({ consumerPort, ref: { id, version, digest, producerAttemptId } }) => [
        consumerPort,
        { id, version, digest, producerAttemptId },
      ]),
    ),
  };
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
    id: `exported-${key}`,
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
function transfer(source: string, prompt: string, learned: boolean) {
  const [label, value] = source.split('=');
  const exact = (learned && label === 'SKU') || prompt.includes('Keep identifiers as text');
  return exact ? source : `${label}=${Number(value)}`;
}
const check = commandNode(
  { executable: '/usr/bin/cmp', args: ['-s', '{{input.candidate}}', '{{input.expected}}'] },
  'check',
  'candidate',
  undefined,
  { expected: { kind: 'file', required: true } },
);
const candidate = { role: 'export', key: 'export/1', port: 'candidate' };
const verification = { role: 'check', key: 'check/1' };

function setup(capture = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-stock-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const owner = { project: 'warehouse', directory: join(root, 'project'), topics };
  const executable = realpathSync('/usr/bin/true');
  const makeNode = (assets: TemplateAssets, stable = false) =>
    generatorNode(
      {
        runner: 'codex',
        executable,
        prompt: 'Export the SKU.',
        ...(capture && { trajectory: 'development' }),
        memory: { topics },
        ...(stable && { release: 'stable' }),
      },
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
      ...(capture && { allowDevelopmentTrajectories: true }),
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
    stable: false,
    executionPolicy: policy,
    wrongInput: false,
    reversed: false,
    alternateInput: false,
    aborted: false,
    wrongVerdict: false,
    failBeforeWrite: false,
    explanation: 'Treat SKU as a string and preserve leading zeros.',
    units: 'text',
  };
  const definition: RegisteredWorkflow = {
    id: 'sku-export',
    revision: 'v1',
    bind: (_parameters, assets) => ({ export: makeNode(assets, options.stable), check }),
    evaluation: () => ({
      roles: ['check'],
      conditions: { units: options.units },
      ...(options.alternateInput && { candidateInputs: { check: 'expected' } }),
    }),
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
            inputs: {
              expected: options.reversed ? written.outputs.candidate! : source,
              candidate:
                options.wrongInput || options.reversed ? source : written.outputs.candidate!,
            },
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
      if (options.aborted) {
        // A JavaScript adapter can still return this invalid shape.
        const aborted = { status: 'aborted' as const, feedback };
        return aborted as { status: 'aborted' };
      }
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
      input: { text: 'SKU=001' },
      budget: { maxIterations: 1 },
    }),
  );
  async function invoke(name: string, action: string, approval?: string) {
    const args = [
      action,
      '--data-dir',
      join(root, name),
      '--policy',
      options.executionPolicy,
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
        approval?: { id: string; value: { prompt?: string } };
        releases?: Record<string, string>;
        outputs?: { digest: string }[];
      };
    } finally {
      stream.mockRestore();
    }
  }
  async function start(name: string) {
    let result = await invoke(name, 'run');
    expect(result.status).toBe('waiting_approval');
    while (result.status === 'waiting_approval') {
      result = await invoke(name, 'decide', result.approval!.id);
    }
    return result;
  }
  function history(name: string, role = 'export') {
    const { memory } = JSON.parse(readFileSync(join(root, name, 'workflow-manifest.json'), 'utf8'));
    const project = MemoryHost.view(owner);
    try {
      return project.rsi.developmentHistory({
        workflow: definition.id,
        role,
        topics,
        contractDigest: memory.contractDigest,
      });
    } finally {
      project.close();
    }
  }
  return {
    start,
    invoke,
    history,
    options,
    root,
    owner,
    policy,
    config,
    node,
    executable,
    definition,
  };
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

// A fixture for the supervisor's captured bytes, not an Agent process. Conversion and
// receipt joins use the same public archive and ATIF SDK as an owner application.
function developmentBytes(archive: RunArchive, attemptId: string, prompt: string) {
  const context = archive.context(attemptId)!;
  const events = [
    { type: 'thread.started', thread_id: 'synthetic' },
    { type: 'item.completed', item: { id: 'one', type: 'agent_message', text: 'START-EXPORT' } },
    {
      type: 'item.completed',
      item: { id: 'two', type: 'agent_message', text: 'x'.repeat(16000) },
    },
    { type: 'item.completed', item: { id: 'three', type: 'agent_message', text: 'END-EXPORT' } },
    { type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } },
  ];
  const raw = Buffer.from(events.map(event => `${JSON.stringify(event)}\n`).join(''));
  const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
  vi.spyOn(archive, 'trajectorySource').mockImplementation(id => {
    expect(id).toBe(attemptId);
    return {
      status: 'captured',
      raw,
      prompt,
      evidence: {
        runId: archive.runId,
        attemptId,
        runner: { id: 'codex', version: 1 },
        role: context.role,
        manifestDigest: context.manifestDigest,
        nodeDigest: context.nodeDigest,
        envelopeDigest: context.envelopeDigest,
        state: 'completed',
        ...context.trajectory!,
        status: 'captured',
        digest: sha(raw),
        bytes: raw.length,
        promptDigest: sha(prompt),
        startedAt: '2026-01-01T00:00:00Z',
        durationMs: 100,
        exitCode: 0,
        signal: null,
        timedOut: false,
      },
    };
  });
}

it('rejects another CLI directory with identical attempts and Memory before reading ATIF', async () => {
  const { invoke, root, owner, node, definition, policy, executable } = setup(true);
  const a = await invoke('a', 'run');
  const b = await invoke('b', 'run');
  for (const [name, run] of [
    ['a', a],
    ['b', b],
  ] as const)
    expect((await invoke(name, 'decide', run.approval!.id)).status).toBe('rejected');
  const read = (name: string) =>
    JSON.parse(readFileSync(join(root, name, 'workflow-manifest.json'), 'utf8'));
  const left = read('a');
  const right = read('b');
  expect(left.memory.runId).not.toBe(right.memory.runId);
  expect(left.memory.snapshots).toEqual(right.memory.snapshots);
  const target = {
    workflow: definition.id,
    role: 'export',
    node,
    contractDigest: left.memory.contractDigest,
  };
  const project = MemoryHost.open(owner);
  onTestFinished(() => project.close());
  const records = project.records({
    workflow: target.workflow,
    role: target.role,
    contractDigest: target.contractDigest,
    topics,
  }).records;
  expect(records).toHaveLength(2);
  expect(records[0]!.document.reportDigest).toBe(records[1]!.document.reportDigest);
  const id = records.find(row => row.document.runId === left.memory.runId)!.id;
  const input = {
    target,
    topics,
    original: 'Export the SKU.',
    hypothesis: {
      mechanism: 'Retain leading zeros',
      prediction: 'Preserve SKU',
      guard: 'No added prefix',
      asset: { kind: 'prompt' as const, id: (node.config.promptRef as AssetRef).id },
      evidence: [id],
    },
  };
  for (const name of ['a', 'b']) {
    await withCliArchive(
      {
        dataDir: join(root, name),
        policyPath: policy,
        runners: { codex: { executable } },
        runId: left.runId,
      },
      async archive => {
        const read = vi.spyOn(archive, 'trajectorySource');
        const propose = vi.fn(async () => ({ kind: 'prompt' as const, text: 'Copy SKU' }));
        const result = project.rsi.suggest(input, { archive, python: '/fixture/python', propose });
        await expect(result).rejects.toThrow(name === 'a' ? /ATIF unavailable/ : /matching source/);
        expect(read).toHaveBeenCalledTimes(name === 'a' ? 1 : 0);
        expect(propose).not.toHaveBeenCalled();
      },
      [definition],
    );
  }
}, 20000);

async function captureFixture() {
  const fixture = setup(true);
  const { start, history, root, owner, node, definition, policy, executable } = fixture;
  expect((await start('failed')).status).toBe('rejected');
  expect((await start('recalled')).status).toBe('verified');
  const rows = history('failed');
  const failed = rows.find(row => row.document.trial?.outcome === 'reject')!;
  const test = stockPlan(fixture, rows);
  const { plan, original } = test;
  const dataDir = join(root, 'failed');
  const manifest = JSON.parse(readFileSync(join(dataDir, 'workflow-manifest.json'), 'utf8'));
  const target = {
    workflow: definition.id,
    role: 'export',
    node,
    contractDigest: failed.document.contractDigest!,
  };
  const input = {
    topics,
    target,
    original,
    hypothesis: plan.hypothesis!,
    candidate: { kind: 'prompt' as const, text: 'Export digits as identifiers.' },
  };
  const project = MemoryHost.open(owner);
  onTestFinished(() => project.close());
  const { rsi } = project;
  const open = {
    dataDir,
    policyPath: policy,
    runners: { codex: { executable } },
    runId: manifest.runId,
  };

  return {
    root,
    rsi,
    definition,
    open,
    failed,
    input,
    test,
    snapshot: manifest.memory.snapshots.export as string,
  };
}

function checkedProposal({
  test,
  root,
  failed,
  input,
  snapshot,
}: Awaited<ReturnType<typeof captureFixture>>) {
  const { original, text, task } = test;
  return vi.fn(async (context: ReflectionContext) => {
    expect(Object.keys(context).sort()).toEqual([
      'asset',
      'history',
      'hypothesis',
      'scope',
      'trial',
    ]);
    expect(context.trial).toMatchObject({
      documentId: failed.id,
      matchesBaseline: true,
      memoryDigest: snapshot,
      candidateDigest: failed.document.trial!.candidateDigest,
      evaluation: {
        hardPassed: false,
        exitCode: 1,
        reportDigest: failed.document.reportDigest,
      },
    });
    expect(context.trial.atif).toContain('START-EXPORT');
    expect(context.trial.atif).toContain('END-EXPORT');
    expect(context.trial.atif).toContain('x'.repeat(16000));
    expect(context.asset).toEqual({
      original,
      baseline: original,
      candidate: input.candidate.text,
    });
    expect(context.history.map(row => row.document.trial!.outcome)).toEqual(['reject', 'pass']);
    for (const excluded of [task, 'BARCODE=0073', 'LOT=0029', 'synthetic-noncredential', root])
      expect(JSON.stringify(context)).not.toContain(excluded);
    return { kind: 'prompt' as const, text };
  });
}

async function searchPrompt(
  context: ReflectionContext,
  python: string,
  root: string,
  text: string,
  task: string,
) {
  const transcript = join(root, 'only-synthetic-development.jsonl');
  let reflected = 0;
  const search = await runOptimizer({
    python,
    transcript,
    config: {
      mode: 'offline',
      baselinePrompt: context.asset.baseline,
      reflectionRemaining: 1,
    },
    async callback(request) {
      if (request.kind === 'reflect') {
        reflected++;
        expect(JSON.stringify(request.modelInput)).toContain('END-EXPORT');
        expect(JSON.stringify(request.modelInput)).not.toContain(task);
        return { status: 'ok', value: text };
      }
      if (request.kind === 'proposal') return { status: 'ok', value: null };
      const correct = transfer('SKU=001', request.prompt, false) === 'SKU=001';
      return {
        status: 'ok',
        value: { score: Number(correct), ...(correct ? {} : { context }) },
      };
    },
  });
  expect(search).toMatchObject({ gepaBest: { prompt: text } });
  expect(reflected).toBe(1);
  return { kind: 'prompt' as const, text };
}

async function validateCaptured(
  test: ReturnType<typeof stockPlan>,
  change: ValidationPlan['change'],
) {
  const { workspace, plan } = test;
  const gate = new Workbench(
    workspace,
    {
      run: false,
      resume: false,
      cancel: false,
      decide: false,
      memory: true,
      rsi: true,
      validate: true,
    },
    undefined,
    [{ ...plan, change }],
  );
  const page = await gate.learning({});
  if (!('scope' in page) || !page.releases) throw new Error('Missing registered releases');
  const row = page.releases.candidates[0]!;
  if (!('id' in row)) throw new Error(row.reason);
  await gate.validate({ scope: page.scope.id, id: row.id });
  expect(test.dispatches).toBe(1);
}

const atif = process.env.ADF_ATIF_PYTHON;
it.skipIf(!atif)(
  'reflects on a complete registered development trace and validates capture-free variants once',
  async () => {
    const fixture = await captureFixture();
    const { root, rsi, definition, open, failed, input, test } = fixture;
    const { plan, task, original, text } = test;
    const { target } = input;
    const { node } = target;
    await withCliArchive(
      open,
      async archive => {
        const propose = checkedProposal(fixture);
        const host = { archive, python: atif!, propose };
        await expect(rsi.suggest(input, host)).rejects.toThrow(/ATIF unavailable/);
        developmentBytes(archive, failed.document.trial!.producerId, original);
        await expect(rsi.suggest({ ...input, original: 'wrong' }, host)).rejects.toThrow(
          /original/,
        );
        await expect(
          rsi.suggest({ ...input, hypothesis: { ...input.hypothesis, evidence: [task] } }, host),
        ).rejects.toThrow(/development evidence/);
        await expect(
          rsi.suggest({ ...input, target: { ...target, contractDigest: digest('changed') } }, host),
        ).rejects.toThrow(/development evidence/);
        expect(propose).not.toHaveBeenCalled();
        await expect(
          rsi.suggest(input, {
            ...host,
            propose: async () => ({ kind: 'prompt', text, permissions: ['other'] }),
          }),
        ).rejects.toThrow(/asset change/);
        const suggestion = await rsi.suggest(input, {
          ...host,
          review: async request => {
            expect(Object.keys(request).sort()).toEqual(['baseline', 'hypothesis', 'proposed']);
            return { concern: 'Check numeric fields', probe: 'Try an amount and a SKU together' };
          },
        });
        expect(suggestion).toMatchObject({ change: plan.change, advisory: { status: 'probe' } });
        expect(propose).toHaveBeenCalledTimes(1);
        expect(rsi.timeline(target)).toEqual([]);
        if (process.env.ADF_GEPA_PYTHON) {
          const python = process.env.ADF_GEPA_PYTHON;
          const result = await rsi.suggest(input, {
            ...host,
            propose: async context => {
              return searchPrompt(context, python, root, text, task);
            },
          });
          expect(result.change).toEqual(suggestion.change);
        }
        await selectStock(test, suggestion.change);
        await validateCaptured(test, suggestion.change);
        expect(node.config.trajectory).toBe('development');
        const review = rsi.timeline(target).find(event => event.kind === 'review')!;
        expect(review).toMatchObject({ verdict: 'requires_owner_review' });
        // Even after a final receipt is in the same project the reflection port sees only dev.
        await rsi.suggest(input, host);
        const approval = { owner: 'fixture', reason: 'Verified the paired record.' };
        expect(() => rsi.publish(review.id, approval)).toThrow(/trusted workflow rule/);
        rsi.registerRule(target, plan.rule!);
        const release = rsi.publish(review.id, approval);
        await rsi.suggest(
          { ...input, candidate: { kind: 'prompt', text: 'A new text rule.' } },
          {
            ...host,
            propose: async context => {
              expect(context.asset).toEqual({
                original,
                baseline: text,
                candidate: 'A new text rule.',
              });
              expect(context.trial.matchesBaseline).toBe(false);
              expect(JSON.stringify(context)).not.toContain(task);
              expect(JSON.stringify(context)).not.toContain(review.id);
              return { kind: 'prompt', text: 'New review text.' };
            },
          },
        );
        expect(rsi.select(target, 'stable').node.config.trajectory).toBe('development');
        await expect(
          rsi.suggest(input, {
            ...host,
            propose: async () => {
              rsi.rollback(release.id, {
                owner: 'fixture',
                reason: 'Restore while a suggestion is pending.',
              });
              return { kind: 'prompt', text: 'Stale change.' };
            },
          }),
        ).rejects.toThrow(/reflection inputs changed/);
        expect(rsi.select(target, 'stable').node).toEqual(node);
      },
      [definition],
    );
  },
  30000,
);

async function stockArm(
  run: LocalTrial,
  variant: Revision,
  definition: RegisteredWorkflow,
  source: ArtifactRef,
  original: string,
) {
  for (const body of [original, ...variant.texts]) await run.blobs.putBytes(Buffer.from(body));
  const steps = {
    kind: 'registered' as const,
    id: definition.id,
    revision: definition.revision,
    parameters: {},
    evaluation: definition.evaluation!({}, { export: variant.node, check }),
    nodes: { export: variant.node, check },
  };
  const input = { runId: run.runId, source, maxIterations: 1, parameters: {} };
  await executeRegistered(definition, steps, input, run, { action: 'run' }, false);
  const artifact = run.worker
    .archive!.committed(candidate.key, variant.node.runner)
    .output('candidate');
  const rounds = new RoundReader(run.runId, run.worker, run.receipts, run.blobs);
  const produce = {
    role: 'export',
    key: candidate.key,
    node: variant.node,
    inputs: { source },
  };
  const verify = {
    ...verification,
    node: check,
    inputs: { expected: source, candidate: artifact },
  };
  expect(() =>
    rounds.commandEvaluation({ ...produce, key: 'wrong' }, 'candidate', verify, run),
  ).toThrow();
  expect(() =>
    rounds.commandEvaluation(produce, 'candidate', verify, { ...run, candidateInput: 'expected' }),
  ).toThrow();
  const result = rounds.commandEvaluation(produce, 'candidate', verify, run);

  return result;
}

function stockPlan(
  fixture: ReturnType<typeof setup>,
  documents: ReturnType<ReturnType<typeof setup>['history']>,
) {
  const { root, owner, policy, config, node, executable, definition } = fixture;
  const development = documents.find(row => row.document.trial?.outcome === 'reject')!;
  const revision = digest('identifier-rule-v1');
  const registry = join(root, 'registry.json');
  const runners = { codex: { executable } };
  writeFileSync(registry, JSON.stringify({ stock: { config, policy, runners } }));
  const workspace = new Workspace(
    join(root, 'state'),
    registry,
    true,
    new WorkflowRegistry([definition]),
  );
  const original = 'Export the SKU.';
  const text = `${original} Keep identifiers as text.`;
  const selection = 'LOT=0029';
  const final = 'BARCODE=0073';
  const taskDigest = (value: string) => createHash('sha256').update(value).digest('hex');
  const sample = (family: string, task: string) => ({
    family,
    taskDigest: task,
    sourceDigest: task,
  });
  const split = {
    development: [sample('stock', development.document.taskDigest!)],
    selection: [sample('batch', taskDigest(selection))],
    final: [sample('barcode', taskDigest(final))],
  };
  const project = MemoryHost.open(owner);
  try {
    project.rsi.registerSplit(split);
  } finally {
    project.close();
  }
  const task = taskDigest(final);
  const evalSpecDigest = digest(check);
  let dispatches = 0;
  let testedNode: string | undefined;
  const plan: ValidationPlan = {
    profile: 'stock',
    role: 'export',
    revision,
    split,
    cases: [{ taskDigest: task, gate: { evalSpecDigest } }],
    basis: 'observations',
    summary: 'Prevent identifier coercion',
    change: { kind: 'prompt', text },
    hypothesis: {
      mechanism: 'Treat identifier fields as strings before serializing them.',
      evidence: [development.id],
      prediction: 'Prefixed identifiers match byte-for-byte.',
      guard: 'The verifier must accept the full record.',
      asset: { kind: 'prompt', id: (node.config.promptRef as AssetRef).id },
    },
    rule: {
      id: 'exact',
      revision,
      allowFailedBaseline: true,
      evaluate(rows) {
        return rows.every(row => row.proposed.passed && !row.baseline.passed)
          ? { decision: 'accept', reason: 'corrected' }
          : { decision: 'reject', reason: 'no_improvement' };
      },
    },
    async prepare({ planId, target, rule, check: assertCurrent }) {
      expect(target.contractDigest).toBe(development.document.contractDigest);
      const controls = {
        workflow: definition.id,
        roles: { export: evaluationNode(target.node), check },
        contractDigest: target.contractDigest!,
        policy: loadHostPolicy(policy),
        planId,
        revision,
        runners,
        autonomous: ['export'],
        check: assertCurrent,
      };
      return prepareLocalTrials(controls, async session => {
        const common = session();
        const memoryDigest = common.memory.manifest.snapshots.export!;
        expect(common.memory.readOnly).toBe(true);
        const source: ArtifactRef = {
          id: 'barcode',
          version: 1,
          kind: 'file',
          parents: [],
          producerAttemptId: null,
          digest: (await common.blobs.putBytes(Buffer.from(final))).digest,
        };
        const sourceCheckpoint = digest([source, memoryDigest, revision]);
        return [
          {
            holdout: {
              taskDigest: source.digest,
              sourceCheckpoint,
              memoryDigest,
              evaluator: check.runner,
              controlsDigest: digest([planId, revision, evalSpecDigest]),
              gate: { ...rule!, evalSpecDigest },
            },
            async run(reader, id) {
              dispatches++;
              const variants = reader.variants(target, id);
              expect(variants.baseline.node.config.trajectory).toBeUndefined();
              expect(variants.proposed.node.config.trajectory).toBeUndefined();
              testedNode = digest(variants.proposed.node);
              const { experimentDigest } = variants.tests[0]!;
              async function arm(side: 'baseline' | 'proposed') {
                const result = await stockArm(
                  session(side),
                  variants[side],
                  definition,
                  source,
                  original,
                );
                return { ...result, experimentDigest, sourceCheckpoint };
              }
              return { baseline: await arm('baseline'), proposed: await arm('proposed') };
            },
          },
        ];
      });
    },
  };

  return {
    workspace,
    plan,
    original,
    text,
    task,
    selection,
    fixture,
    contractDigest: development.document.contractDigest!,
    get dispatches() {
      return dispatches;
    },
    get testedNode() {
      return testedNode;
    },
  };
}

// Run only the declared selection request on a snapshot taken before either decision.
async function selectStock(test: ReturnType<typeof stockPlan>, change = test.plan.change) {
  const { selection, plan, original, contractDigest } = test;
  const { owner, definition, node, root } = test.fixture;
  const project = MemoryHost.open(owner);
  try {
    const blobs = new BlobStore(join(root, 'replay'));
    const scope = {
      runId: 'selection',
      workflow: definition.id,
      roles: { export: evaluationNode(node) },
      contractDigest,
    };
    const frozen = await project.freeze(scope, blobs);
    const memory = new MemoryRun(owner, scope, frozen.manifest, blobs);
    const replay = await prepareShadowReplay(
      project.rsi,
      blobs,
      { ...plan, change },
      {
        requests: [{ input: selection, external: 'stock-schema-v1', soloMs: 10 }],
        deadlineMs: 12,
        mode: { kind: 'fixed', baseline: { kind: 'prompt', text: original }, memory: [memory] },
      },
      {
        decide({ input, asset, memory }) {
          const learned = memory.ids.some(id =>
            memory.recall(id)?.includes('preserve leading zeros'),
          );
          return { output: transfer(input, asset.text, learned), ms: 10 };
        },
        grade(_task, output) {
          return { passed: output === selection };
        },
      },
    );
    const result = await replay.run();
    expect(result).toMatchObject({ status: 'inspect', count: 1, gain: 1 });
    expect(JSON.stringify(result)).not.toContain(test.task);
    expect(test.dispatches).toBe(0);
  } finally {
    project.close();
  }
}

it('validates a registered Prompt in the workbench and pins stable and rollback in new CLI runs', async () => {
  const fixture = setup();
  const { start, invoke, history, options, root, policy, node } = fixture;
  expect((await start('development')).status).toBe('rejected');
  expect((await start('recall')).status).toBe('verified');
  const documents = history('recall');
  const test = stockPlan(fixture, documents);
  const { workspace, plan, original, text, task } = test;
  await selectStock(test);
  const grants = {
    run: false,
    resume: false,
    cancel: false,
    decide: false,
    memory: true,
    rsi: true,
  };
  const read = new Workbench(workspace, grants, undefined, [plan]);
  async function page() {
    const result = await read.learning({});
    if (!('scope' in result) || !result.releases) throw new Error('Missing registered releases');
    return { scope: result.scope.id, ...result.releases };
  }
  const initial = await page();
  const candidateRow = initial.candidates[0]!;
  if (!('id' in candidateRow)) throw new Error(candidateRow.reason);
  const request = { scope: initial.scope, id: candidateRow.id };
  const change = await read.change(request);
  expect(change).toMatchObject({
    before: original,
    after: text,
    hypothesis: { guard: plan.hypothesis!.guard },
  });
  expect(JSON.stringify(change)).not.toContain(task);
  expect(() => read.validate(request)).toThrow();
  const validator = new Workbench(workspace, { ...grants, validate: true }, undefined, [plan]);
  await validator.validate(request);
  await validator.validate(request);
  expect(test.dispatches).toBe(1);
  expect(history('recall')).toEqual(documents);
  const latest = (await page()).proposals[0]!;
  expect(latest.review).toMatchObject({
    accepted: true,
    passed: 1,
    impact: { baselinePassed: 0, proposedPassed: 1 },
  });
  const approval = {
    scope: initial.scope,
    id: latest.review!.id,
    action: 'publish',
    reason: 'Verified the frozen identifier contract.',
  };
  expect(() => validator.decide(approval)).toThrow();
  const publisher = new Workbench(workspace, { ...grants, publish: true }, undefined, [plan]);
  publisher.decide(approval);
  const release = (await page()).versions[0]!;
  options.stable = true;
  // Releasing the Prompt cannot expand the run policy. The owner approves the exact node separately.
  await expect(invoke('unapproved', 'run')).rejects.toThrow(/absent from the host policy/);
  const approved = JSON.parse(readFileSync(policy, 'utf8'));
  approved.trustedExecution.push({ runner: node.runner, nodeDigest: test.testedNode });
  options.executionPolicy = join(root, 'approved.json');
  writeFileSync(options.executionPolicy, JSON.stringify(approved));
  const applied = await invoke('applied', 'run');
  expect(applied.approval!.value.prompt).toContain('Keep identifiers as text');
  expect(applied.releases?.export).toBe(release.id);
  publisher.decide({ ...approval, id: release.id, action: 'rollback' });
  const rolled = await invoke('rolled', 'run');
  expect(rolled.approval!.value.prompt).toBe(original);
  expect(rolled.releases?.export).not.toBe(release.id);
  expect((await invoke('applied', 'status')).releases?.export).toBe(release.id);
  expect((await page()).candidates[0]).toMatchObject({ reason: 'consumed' });
  // A command verifier pins its node, not a sealed dataset. New inputs may reuse it.
  const config = JSON.parse(readFileSync(fixture.config, 'utf8'));
  config.input.text = 'SKU=00387';
  writeFileSync(fixture.config, JSON.stringify(config));
  expect((await start('fresh')).status).toBe('verified');
  const fresh = history('fresh')[0]!.document;
  const manifest = JSON.parse(readFileSync(join(root, 'fresh', 'workflow-manifest.json'), 'utf8'));
  expect(fresh.runId).toBe(manifest.memory.runId);
  expect(fresh.taskDigest).toBe(createHash('sha256').update(config.input.text).digest('hex'));
  expect(fresh.taskDigest).not.toBe(documents[0]!.document.taskDigest);
  expect(fresh.contractDigest).toBe(test.contractDigest);
}, 30_000);

function batchFixture() {
  const fixture = setup();
  const { definition } = fixture;
  const second = { ...candidate, key: 'export/2' };
  const notes: WorkflowFeedback[] = [
    { candidate, verification, summary: 'Round one', fact: 'Coercion changed the identifier.' },
    {
      candidate: second,
      verification: { ...verification, key: 'check/2' },
      summary: 'Round two',
      fact: 'The second export matched its input.',
    },
  ];
  definition.graph = operations =>
    new StateGraph(state)
      .addNode('transfer', async ({ source }) => {
        let current = source;
        for (const note of notes) {
          const result = await operations.execute({
            ...note.candidate,
            inputs: { source: current },
          });
          const output = result.outputs.candidate!;
          const checked = await operations.execute({
            ...note.verification,
            inputs: { expected: current, candidate: output },
          });
          expect(checked.outcome).toBe(current === source ? 'reject' : 'pass');
          current = output;
        }
        return { passed: true };
      })
      .addEdge(START, 'transfer')
      .addEdge('transfer', END);
  return { ...fixture, second, notes };
}

it.each(['verified', 'completed', 'no_valid_candidate'] as const)(
  'records each committed command verdict for %s and replays the batch idempotently',
  async status => {
    const { definition, start, invoke, history, notes, second } = batchFixture();
    definition.complete = () =>
      status === 'verified'
        ? { status, outputs: [second], feedback: notes }
        : { status, feedback: notes };
    expect((await start('rounds')).status).toBe(status);
    const records = history('rounds');
    expect(
      records.map(({ document }) => [document.summary, document.trial?.outcome]).sort(),
    ).toStrictEqual([
      ['Round one', 'reject'],
      ['Round two', 'pass'],
    ]);
    await invoke('rounds', 'resume');
    expect(history('rounds')).toStrictEqual(records);
  },
);

it.each(['wrong receipt', 'invalid fact', 'conflicting event'])(
  'rolls back the entire batch on a later %s',
  async failure => {
    const { definition, start, history, notes } = batchFixture();
    const first = notes[0]!;
    const last = notes[1]!;
    const invalid = {
      'wrong receipt': { ...last, verification },
      'invalid fact': { ...last, fact: '' },
      'conflicting event': { ...first, fact: last.fact },
    }[failure]!;
    definition.complete = () => ({ status: 'completed', feedback: [first, invalid] });
    await expect(start('invalid')).rejects.toThrow(
      /matching verdict|Invalid development feedback|Conflicting feedback/,
    );
    expect(history('invalid')).toStrictEqual([]);
  },
);

it.each(['consumed', 'unrelated', 'missing'] as const)(
  'checks upstream feedback against the %s diagnosis attempt',
  async lineage => {
    const { definition, start, history, node, policy } = setup();
    const relay = copyNode('source', 'copied');
    const owner = JSON.parse(readFileSync(policy, 'utf8'));
    owner.trustedExecution.push({ runner: relay.runner, nodeDigest: digest(relay) });
    writeFileSync(policy, JSON.stringify(owner));
    const bind = definition.bind!;
    definition.bind = (parameters, assets) => ({
      ...bind(parameters, assets),
      diagnose: node,
      relay,
    });
    definition.graph = operations =>
      new StateGraph(state)
        .addNode('transfer', async ({ source }) => {
          const diagnosis = await operations.execute({
            role: 'diagnose',
            key: 'diagnose/1',
            inputs: { source },
          });
          const copy = await operations.execute({
            role: 'relay',
            key: 'relay/1',
            inputs: { source: diagnosis.outputs.candidate! },
          });
          const written = await operations.execute({
            ...candidate,
            inputs: { source: lineage === 'unrelated' ? source : copy.outputs.copied! },
          });
          const measured = await operations.execute({
            ...verification,
            inputs: { expected: copy.outputs.copied!, candidate: written.outputs.candidate! },
          });
          return { passed: measured.outcome === 'pass' };
        })
        .addEdge(START, 'transfer')
        .addEdge('transfer', END);
    definition.complete = (_values, { archive }) => {
      const recipientAttempt = archive.committed('diagnose/1', node.runner).attemptId;
      const note = { candidate, verification, summary: 'Diagnosis', fact: 'Check the identifier.' };
      return {
        status: 'completed',
        feedback: [
          note,
          { ...note, recipient: 'diagnose', ...(lineage !== 'missing' && { recipientAttempt }) },
        ],
      };
    };
    if (lineage !== 'consumed') {
      await expect(start('lineage')).rejects.toThrow(
        /Unrelated feedback recipient|explicit recipientAttempt/,
      );
      expect(history('lineage')).toStrictEqual([]);
      expect(history('lineage', 'diagnose')).toStrictEqual([]);
      return;
    }
    await start('lineage');
    expect(history('lineage')[0]!.document.trial?.outcome).toBe('pass');
    const upstream = history('lineage', 'diagnose')[0]!.document;
    expect(upstream.upstream).toMatchObject({
      outcome: 'pass',
      recipientAttempt: expect.stringMatching(/^attempt-/),
    });
    expect(upstream).not.toHaveProperty('trial');
  },
);

it('vetoes a holdout sharing a registered evaluator even after cancellation before completion', async () => {
  const { definition, owner, invoke, policy, history } = setup();
  const bind = definition.bind!;
  const evaluator = (assets: TemplateAssets) => ({
    kind: 'exec' as const,
    runner: evaluationRunner,
    inputs: { candidate: { kind: 'file' as const, required: true } },
    outputs: { report: { kind: 'eval-report' as const } },
    outcomes: ['pass', 'reject'],
    config: {
      candidatePort: 'candidate',
      reportOutputPort: 'report',
      passOutcome: 'pass',
      failOutcome: 'reject',
      evalSpecDigest: assets.text(
        canonicalJson({
          verifierDigest: assets.text('verify'),
          testSetDigest: assets.text('test'),
          referenceOutputDigest: assets.text('expected'),
          compilerArgs: [],
          metric: 'checked',
          direction: 'maximize',
          aggregation: 'mean',
          toolchain: { version: 'test', verifierExecutable: process.execPath },
        }),
      ),
    },
  });
  const node = evaluator(new TemplateAssets({}));
  definition.bind = (parameters, assets) => ({
    ...bind(parameters, assets),
    evaluate: evaluator(assets),
  });
  const updated = JSON.parse(readFileSync(policy, 'utf8'));
  updated.trustedExecution.push({ runner: node.runner, nodeDigest: digest(node) });
  writeFileSync(policy, JSON.stringify(updated));
  expect((await invoke('frozen', 'run')).status).toBe('waiting_approval');
  expect((await invoke('frozen', 'cancel')).status).toBe('cancelled');
  expect(history('frozen')).toStrictEqual([]);
  const project = MemoryHost.view(owner);
  try {
    const cases = [
      { taskDigest: digest('unseen input'), gate: { evalSpecDigest: node.config.evalSpecDigest } },
    ];
    expect(
      project.rsi.preview({} as Parameters<typeof project.rsi.preview>[0], cases),
    ).toStrictEqual({ eligible: false, reason: 'overlap' });
  } finally {
    project.close();
  }
});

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

it('pins a non-default verifier input to a distinct registered contract', async () => {
  const { start, history, options } = setup();
  options.reversed = true;
  options.alternateInput = true;
  expect((await start('alternate')).status).toBe('rejected');
  expect(history('alternate')).toHaveLength(1);
  options.reversed = false;
  options.alternateInput = false;
  expect((await start('default')).status).toBe('rejected');
  expect(history('default')).toHaveLength(1);
  expect(history('default')[0]!.document.contractDigest).not.toBe(
    history('alternate')[0]!.document.contractDigest,
  );
});

it('does not turn a failed verification into feedback after an aborted graph', async () => {
  const { start, history, options } = setup();
  options.aborted = true;
  expect((await start('aborted')).status).toBe('aborted');
  expect(history('aborted')).toStrictEqual([]);
});

it.each(['wrongInput', 'wrongVerdict', 'reversed'] as const)(
  'rejects unmatched verification %s',
  async field => {
    const { start, history, options } = setup();
    options[field] = true;
    await expect(start('invalid')).rejects.toThrow(/matching verdict/);
    expect(history('invalid')).toEqual([]);
  },
);
