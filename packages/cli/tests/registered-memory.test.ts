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
  type BlobStore,
  loadHostPolicy,
  MemoryHost,
  type MemoryRun,
  type ReceiptStore,
  type Revision,
  RoundReader,
  type TaskRequest,
  type workflowWorker,
} from '@adf/runtime/host';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  commandNode,
  executeCli,
  generatorNode,
  type LocalTrial,
  prepareLocalTrials,
  type RegisteredWorkflow,
  type ValidationPlan,
} from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { Workbench } from '../src/web/workbench.js';
import { executeRegistered } from '../src/workflows/execution.js';
import { WorkflowRegistry } from '../src/workflows/registry.js';
import { Workspace } from '../src/workspace.js';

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
  const source = blobs.read(inputs.source!.digest).toString();
  const prompt = blobs.read((node.config.promptRef as AssetRef).digest).toString();
  const content = transfer(source, prompt, learned);
  const key = digest(['adf.task/v1', runId, request.key]);
  const attemptId = `attempt-${key}`;
  const binding = { key, inputDigest: digest(request), manifestDigest };
  const context = {
    role,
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

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-stock-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const owner = { project: 'warehouse', directory: join(root, 'project'), topics };
  const executable = realpathSync('/bin/true');
  const makeNode = (assets: TemplateAssets, stable = false) =>
    generatorNode(
      {
        runner: 'codex',
        executable,
        prompt: 'Export the SKU.',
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
    wrongVerdict: false,
    failBeforeWrite: false,
    explanation: 'Treat SKU as a string and preserve leading zeros.',
    units: 'text',
  };
  const definition: RegisteredWorkflow = {
    id: 'sku-export',
    revision: 'v1',
    bind: (_parameters, assets) => ({ export: makeNode(assets, options.stable), check }),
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
            inputs: {
              expected: source,
              candidate: options.wrongInput ? source : written.outputs.candidate!,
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
    evaluation: definition.evaluation!({}),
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
  // The owner selects the generic rule on the declared selection input. No final access.
  expect(transfer(selection, original, true)).not.toBe(selection);
  expect(transfer(selection, text, true)).toBe(selection);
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
        roles: { export: target.node, check },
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
    get dispatches() {
      return dispatches;
    },
    get testedNode() {
      return testedNode;
    },
  };
}

it('validates a registered Prompt in the workbench and pins stable and rollback in new CLI runs', async () => {
  const fixture = setup();
  const { start, invoke, history, options, root, policy, node } = fixture;
  expect((await start('development')).status).toBe('rejected');
  expect((await start('recall')).status).toBe('verified');
  const documents = history('recall');
  const test = stockPlan(fixture, documents);
  const { workspace, plan, original, text, task } = test;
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
}, 30_000);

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
