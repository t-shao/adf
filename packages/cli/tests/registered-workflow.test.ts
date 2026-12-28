import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ArtifactRef, canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { evaluationRunner, stepMetadata, taskNode } from '@adf/runtime/host';
import { Annotation, END, interrupt, Send, START, StateGraph } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { handle } from '../src/analysis/catalog.js';
import {
  copyNode,
  executeCli,
  generatorNode,
  type RegisteredWorkflow,
  type WorkflowOperations,
} from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { templateBindings } from '../src/templates/registry.js';
import { Workbench } from '../src/web/workbench.js';
import { taskDefinition } from '../src/workflow-definition.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { WorkflowRegistry } from '../src/workflows/registry.js';
import { Workspace } from '../src/workspace.js';

it('reopens the owner example through CLI and Python across processes', () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-registered-client-'));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const script = fileURLToPath(new URL('./registered-client.py', import.meta.url));
  execFileSync(hostPython(), ['-IB', script, process.execPath, root], { timeout: 40_000 });
}, 45_000);

const state = Annotation.Root({
  source: Annotation<ArtifactRef>(),
  checks: Annotation<number>({ reducer: (count, part) => count + part, default: () => 0 }),
  iteration: Annotation<number>(),
  accepted: Annotation<boolean>(),
  saved: Annotation<string>(),
});
const step = stepMetadata<typeof state.State>();
const save = copyNode('source', 'exported');
const request = { title: 'Confirm export', detail: 'Export two checks?' };
const example: RegisteredWorkflow = {
  id: 'text-export',
  revision: 'v1',
  title: 'External example',
  publicRoutes: ['accept', 'decline'],
  nodeLabels: { publish: 'Export' },
  objective: { metric: 'checked', direction: 'maximize', target: 2 },
  bind: () => ({ publish: save }),
  graph({ execute }) {
    return (
      new StateGraph(state)
        .addNode('scan', () => ({ iteration: 1 }), step('parallel', ['source'], ['iteration']))
        .addNode('check', () => ({ checks: 1 }), step('state', [], ['checks']))
        // Deliberately collide with a bundled workflow's stage. This is not a diagnosis.
        .addNode(
          'review',
          () => {
            const choice: { decision: string } = interrupt({
              ...request,
              internal: 'never publish this',
            });
            return { accepted: choice.decision === 'approve' };
          },
          step('interrupt', ['checks'], ['accepted']),
        )
        .addNode(
          'publish',
          async ({ source }) => {
            const result = await execute({ key: 'save/1', role: 'publish', inputs: { source } });
            return { saved: result.outputs.exported!.digest };
          },
          step({ worker: 'publish' }, ['source'], ['saved']),
        )
        .addEdge(START, 'scan')
        .addConditionalEdges('scan', () => [new Send('check', {}), new Send('check', {})], [
          'check',
        ])
        .addEdge('check', 'review')
        .addConditionalEdges('review', values => (values.accepted ? 'accept' : 'decline'), {
          accept: 'publish',
          decline: END,
        })
        .addEdge('publish', END)
    );
  },
  complete(values, evidence) {
    if (!values.accepted) return { status: 'rejected' };
    const output = evidence.archive.committed('save/1', save.runner).output('exported');
    if (values.saved !== output.digest) throw new Error('Unexpected output');
    return {
      status: 'verified',
      score: Number(values.checks),
      outputs: [{ key: 'save/1', role: 'publish', port: 'exported' }],
    };
  },
  trend(values) {
    return {
      metrics: [{ key: 'checked', direction: 'maximize', label: 'Checks', node: 'check' }],
      points: [{ round: 1, metrics: { checked: Number(values.checks) } }],
    };
  },
};

const grants = { run: true, decide: true, cancel: true, resume: true };
function fixture(definition = example) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-external-')));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  function write(name: string, body: unknown) {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(body));
    return path;
  }
  const config = write('preset.yaml', {
    template: definition.id,
    revision: definition.revision,
    budget: { maxIterations: 2 },
    input: { text: 'private source' },
  });
  const policy = write('policy.json', {
    trustedExecution: [{ runner: save.runner, nodeDigest: digest(save) }],
  });
  const registry = write('profiles.json', { pack: { title: 'Export', config, policy, task: {} } });
  const directory = join(root, 'workspace');
  const open = (registered: RegisteredWorkflow[] = [definition]) =>
    new Workspace(directory, registry, true, new WorkflowRegistry(registered));
  const workspace = open();
  const start = (key: string) => workspace.write(writer => writer.submit('pack', key));
  return { root, open, start, workspace, policy, config, registry, directory };
}

it.each(['bug-triage', 'compiler-opt'])(
  'rejects a legacy v1 %s manifest before reopening or dispatching',
  async kind => {
    const { config, policy, root } = fixture();
    const owner = {
      dataDir: join(root, 'legacy'),
      policyPath: policy,
      workflows: new WorkflowRegistry([example]),
    };
    await executeWorkflowHost({ ...owner, action: 'run', config });
    const marker = join(owner.dataDir, 'workflow-manifest.json');
    const manifest = JSON.parse(readFileSync(marker, 'utf8'));
    expect(manifest.version).toBe('adf.workflow-manifest/v1');
    manifest.workflow.steps = { kind };
    writeFileSync(marker, JSON.stringify(manifest));
    const files = [
      marker,
      join(owner.dataDir, 'receipts.sqlite'),
      join(owner.dataDir, 'graph.sqlite'),
    ];
    const before = files.map(file => readFileSync(file));
    for (const action of ['status', 'resume'] as const) {
      await expect(executeWorkflowHost({ ...owner, action })).rejects.toThrow(
        /Unsupported legacy built-in workflow manifest/,
      );
      expect(files.map(file => readFileSync(file))).toEqual(before);
    }
  },
);

it('pins the parameter objective once and derives the score from the delivered metrics', async () => {
  const objective = vi.fn((parameters: Readonly<Record<string, unknown>>) => ({
    metric: 'checked',
    direction: 'maximize' as const,
    target: Number(parameters.limit),
  }));
  const definition: RegisteredWorkflow = {
    ...example,
    objective,
    complete: () => ({
      status: 'verified',
      outputs: [{ key: 'save/1', role: 'publish', port: 'exported' }],
      metrics: { checked: 2, 'elapsed.ms': 0, 'bytes-out': 14 },
    }),
  };
  const { root, config, policy } = fixture(definition);
  const raw = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...raw, parameters: { limit: 2 } }));
  const owner = {
    dataDir: join(root, 'state'),
    policyPath: policy,
    workflows: new WorkflowRegistry([definition]),
  };
  const initial = await executeWorkflowHost({ ...owner, action: 'run', config });
  const manifest = JSON.parse(readFileSync(join(owner.dataDir, 'workflow-manifest.json'), 'utf8'));
  expect(manifest.workflow.steps.objective).toStrictEqual({
    metric: 'checked',
    direction: 'maximize',
    target: 2,
  });
  const done = await executeWorkflowHost({
    ...owner,
    action: 'decide',
    approval: initial.approval!.id!,
    decision: 'approve',
  });
  expect(done).toMatchObject({
    delivery: { metrics: { checked: 2, 'elapsed.ms': 0, 'bytes-out': 14 }, targetMet: true },
  });
  expect(await executeWorkflowHost({ ...owner, action: 'status' })).toMatchObject({
    delivery: { targetMet: true },
  });
  expect(objective).toHaveBeenCalledExactlyOnceWith({ limit: 2 });
});

it('validates the resolved objective and permits an absent objective', () => {
  const template = new WorkflowRegistry([
    {
      ...example,
      objective: parameters =>
        parameters.enabled ? { metric: 'bad key', direction: 'minimize' } : undefined,
    },
  ]).template(example.id, example.revision);
  const assets = new TemplateAssets({});
  expect(template.build({}, assets)).not.toHaveProperty('objective');
  expect(() => template.build({ parameters: { enabled: true } }, assets)).toThrow(
    /Invalid workflow objective/,
  );
});

it.each([
  { metrics: { checked: 3 }, score: 2, error: /does not match/ },
  { metrics: { '1invalid': 1 }, error: /metric key/ },
  { metrics: { ['x'.repeat(65)]: 1 }, error: /metric key/ },
  { metrics: { checked: NaN }, error: /metrics/ },
  { metrics: { checked: Infinity }, error: /metrics/ },
  { metrics: { checked: -Infinity }, error: /metrics/ },
])('rejects invalid delivery metrics $metrics', async ({ error, ...measurements }) => {
  const { start, workspace } = fixture({
    ...example,
    complete: () => ({
      status: 'verified',
      outputs: [{ key: 'save/1', role: 'publish', port: 'exported' }],
      ...measurements,
    }),
  });
  const { runId, status } = await start('invalid');
  await expect(
    workspace.write(writer => writer.decide(runId, status.approval!.id!, 'approve', 'confirm')),
  ).rejects.toThrow(error);
});

it('merges an explicit score with secondary metrics', async () => {
  const { start, workspace } = fixture({
    ...example,
    complete: () => ({
      status: 'verified',
      outputs: [{ key: 'save/1', role: 'publish', port: 'exported' }],
      score: 0,
      metrics: { size: 14 },
    }),
  });
  const { runId, status } = await start('merge');
  const result = await workspace.write(writer =>
    writer.decide(runId, status.approval!.id!, 'approve', 'confirm'),
  );
  expect(result).toMatchObject({
    delivery: { metrics: { checked: 0, size: 14 }, targetMet: false },
  });
});

it('runs ticket help only through the standalone launcher', async () => {
  const host = fileURLToPath(new URL('../../../examples/ticket-import/host.mjs', import.meta.url));
  expect(execFileSync(process.execPath, [host, '--help'], { encoding: 'utf8' })).toContain(
    '--parallel-validation',
  );
  await expect(executeCli(['run', 'ticket-import', '--data-dir', 'unused'])).rejects.toThrow(
    /one workflow host operation/,
  );
});

it('uses the same external StateGraph for preview, parallel replay, decision, evidence and delivery', async () => {
  const { open, workspace, start } = fixture();
  const app = new Workbench(workspace, grants);
  const before = await app.dashboard();
  expect(before.presets[0]).toMatchObject({ workflow: example.id, limit: 2 });
  const preview = (await app.workflows()).find(view => view.id === example.id)!;
  expect(preview.definition?.annotations?.publish?.role).toBe('publish');
  expect(before.runs).toEqual([]);
  let id = '';
  await app.start('pack', before.presets[0]!.revision!, 'submit', value => {
    id = value;
  });
  const first = await start('submit');
  expect(handle(first.runId)).toBe(id);
  expect(first.status.approval?.value).toEqual({ kind: 'workflow_review', ...request });
  const paused = await app.read(id, true);
  expect(paused.review).toEqual({ approval: first.status.approval?.id, request });
  expect(paused).not.toHaveProperty('stage');
  expect(paused.flow?.steps.map(event => event.nodes)).toContainEqual(['check', 'check']);
  expect(paused.flow?.partial).toBe(false);
  expect(paused.flow?.nodeLabels).toEqual(preview.definition?.nodeLabels);
  expect(paused.flow?.bindings?.workers.publish?.runner).toBe('shell-exec');
  expect(JSON.stringify(paused)).not.toMatch(/private source|never publish this|\/bin\/cp/);
  const locked = new Workbench(open(), { ...grants, decide: false });
  expect((await locked.read(id, true)).review).toBeUndefined();
  await expect(locked.act(id, 'decide')).rejects.toThrow();
  const restarted = new Workbench(open(), grants);
  await expect(
    restarted.act(id, 'decide', { approval: 'stale', decision: 'approve', key: 'wrong' }),
  ).rejects.toThrow();
  const approval = paused.review!.approval;
  await restarted.act(id, 'decide', { approval, decision: 'approve', key: 'choice' });
  const done = await restarted.read(id, true);
  expect(done).toMatchObject({
    phase: 'verified',
    delivery: 'delivered',
    score: 2,
    targetMet: true,
    iteration: 1,
    outputs: [{ kind: 'result' }],
  });
  expect(done.flow?.steps.at(-1)?.nodes).toEqual(['publish']);
  expect(done.trend?.points).toEqual([{ round: 1, metrics: { checked: 2 } }]);
  expect((await restarted.artifact(id, done.outputs[0]!.digest, 1024)).toString()).toBe(
    'private source',
  );
  await expect(restarted.artifact(id, 'a'.repeat(64), 1024)).rejects.toThrow();
  const replay = await workspace.write(writer =>
    writer.decide(first.runId, approval, 'approve', 'choice'),
  );
  expect(replay).toMatchObject({ status: 'verified', executions: { entries: ['completed'] } });
  const second = await start('pair');
  await workspace.write(writer =>
    writer.decide(second.runId, second.status.approval!.id!, 'approve', 'choice'),
  );
  const pair = await restarted.compare(id, handle(second.runId));
  expect(pair.delta).toBe(0);
  expect(pair.trends).toHaveLength(2);
});

it('pins the owner registration and keeps decision and cancellation fences across hosts', async () => {
  const { open, start, workspace } = fixture();
  const { runId, status } = await start('cancel');
  const approval = status.approval!.id!;
  for (const definitions of [[], [{ ...example, revision: 'v2' }]]) {
    const other = open(definitions);
    expect((await new Workbench(other, grants).dashboard()).presets[0]?.issue).toBe(
      'configuration',
    );
    await expect(
      other.write(writer => writer.decide(runId, approval, 'approve', 'wrong')),
    ).rejects.toThrow(/registration|revision/);
  }
  const owner = workspace.binding(runId).owner;
  expect((await executeWorkflowHost({ ...owner, action: 'resume' })).status).toBe(
    'waiting_approval',
  );
  const stopped = await executeWorkflowHost({ ...owner, action: 'cancel' });
  expect(stopped).toMatchObject({
    status: 'cancelled',
    workflow: example.id,
    executions: { entries: [] },
  });
  await expect(executeWorkflowHost({ ...owner, action: 'resume' })).rejects.toThrow(/cancellation/);
  const second = await start('decline');
  const result = await workspace.write(writer =>
    writer.decide(second.runId, second.status.approval!.id!, 'reject', 'no'),
  );
  expect(result).toMatchObject({ status: 'rejected', executions: { entries: [] } });
  expect(result).not.toHaveProperty('outputs');
});

it('fails closed on mismatched registration, policy, manifest or output receipt', async () => {
  expect(() => new WorkflowRegistry([example, example])).toThrow(/Duplicate/);
  for (const id of ['compiler-opt', 'bug-triage']) {
    const registration = { ...example, id };
    expect(new WorkflowRegistry([registration]).resolve(id, example.revision).id).toBe(id);
  }
  for (const id of ['registered', '../path']) {
    expect(() => new WorkflowRegistry([{ ...example, id }])).toThrow();
  }
  const { policy, start } = fixture();
  writeFileSync(policy, JSON.stringify({ trustedExecution: [] }));
  await expect(start('untrusted')).rejects.toThrow(/host policy/);
  const tamper = fixture();
  const { runId } = await tamper.start('modified');
  const owner = tamper.workspace.binding(runId).owner;
  const path = join(owner.dataDir, 'workflow-manifest.json');
  const data = JSON.parse(readFileSync(path, 'utf8'));
  data.workflow.steps.parameters = { changed: true };
  writeFileSync(path, JSON.stringify(data));
  await expect(executeWorkflowHost({ ...owner, action: 'resume' })).rejects.toThrow(/manifest/);
  const bad = fixture({
    ...example,
    complete: () => ({
      status: 'verified',
      outputs: [{ key: 'not-run', role: 'publish', port: 'exported' }],
    }),
  });
  const task = await bad.start('wrong-result');
  await expect(
    bad.workspace.write(writer =>
      writer.decide(task.runId, task.status.approval!.id!, 'approve', 'confirm'),
    ),
  ).rejects.toThrow(/committed evidence/);
});

it('resumes an unrecognized node without resubmitting a committed task', async () => {
  const afterCopy = vi.fn().mockImplementationOnce(() => {
    throw new Error('fixture interrupt');
  });
  const registered: RegisteredWorkflow = {
    ...example,
    graph({ execute }) {
      return new StateGraph(state)
        .addNode('custom', async ({ source }) => {
          const result = await execute({ role: 'publish', key: 'save/1', inputs: { source } });
          afterCopy();
          return {
            saved: result.outputs.exported!.digest,
            accepted: true,
            checks: 2,
            iteration: 1,
          };
        })
        .addEdge(START, 'custom')
        .addEdge('custom', END);
    },
  };
  const { start, open } = fixture(registered);
  await expect(start('crash')).rejects.toThrow('fixture interrupt');
  const app = new Workbench(open(), grants);
  const id = (await app.dashboard()).runs[0]!.id;
  // This graph deliberately inherits a stale chart pointing at the other graph's check node.
  expect((await app.read(id, true)).trend).toBeUndefined();
  expect(await app.read(id, true)).toMatchObject({
    phase: 'interrupted',
    canResume: true,
    executions: { entries: ['completed'] },
  });
  await app.act(id, 'resume');
  expect(await app.read(id, true)).toMatchObject({
    phase: 'verified',
    executions: { entries: ['completed'] },
  });
  expect(afterCopy).toHaveBeenCalledTimes(2);
});
it('does not reserve a plain preset key when its adapter is missing, and accepts class instances', async () => {
  class Workflow implements RegisteredWorkflow {
    id = example.id;
    revision = example.revision;
    bind() {
      return { publish: save };
    }
    graph(port: WorkflowOperations) {
      return example.graph(port);
    }
    complete() {
      return { status: 'completed' } as const;
    }
  }
  const { open, start, config, policy, registry } = fixture(new Workflow());
  writeFileSync(registry, JSON.stringify({ pack: { config, policy } }));
  await expect(open([]).write(writer => writer.submit('pack', 'one'))).rejects.toThrow(
    /registration/,
  );
  expect(open().runs()).toEqual([]);
  expect((await start('one')).status.status).toBe('waiting_approval');
});

it('mounts an entry reference at the configured port and checks the file again before use', async () => {
  const node = copyNode('doc', 'exported');
  const publish = { ...node, config: { ...node.config, inputFiles: { doc: 'work/document' } } };
  const { root, config, policy, registry, workspace } = fixture({
    ...example,
    bind: () => ({ publish }),
    graph({ execute, confirm }) {
      return new StateGraph(state)
        .addNode('copy', async ({ source }) => {
          if (!confirm(request)) throw new Error('Not approved');
          await execute({ key: 'copy', role: 'publish', inputs: { doc: source } });
          return { accepted: true };
        })
        .addEdge(START, 'copy')
        .addEdge('copy', END);
    },
    complete: () => ({
      status: 'verified',
      outputs: [{ key: 'copy', role: 'publish', port: 'exported' }],
    }),
  });
  const file = join(root, 'source.txt');
  const task = { inputs: { entry: { entry: true, root, kind: 'file', mode: 'reference' } } };
  writeFileSync(registry, JSON.stringify({ pack: { config, policy, task } }));
  writeFileSync(
    policy,
    JSON.stringify({
      trustedExecution: [{ runner: publish.runner, nodeDigest: digest(publish) }],
    }),
  );
  writeFileSync(file, 'reference data');
  const approve = async (key: string, change: boolean) => {
    const { runId, status } = await workspace.write(writer =>
      writer.submit('pack', key, {
        task: { inputs: { entry: { path: 'source.txt' } }, metadata: {} },
      }),
    );
    if (change) writeFileSync(file, 'other data');
    const app = new Workbench(workspace, grants);
    const id = handle(runId);
    await app.act(id, 'decide', { approval: status.approval!.id!, decision: 'approve', key });
    const view = await app.read(id, true);
    return (await app.artifact(id, view.outputs[0]!.digest, 1024)).toString();
  };
  expect(await approve('stable', false)).toBe('reference data');
  await expect(approve('changed', true)).rejects.toThrow(/changed|failed/i);
}, 30_000);

it('commits both parallel worker calls and reuses their receipts on resume', async () => {
  const { start, open } = fixture({
    ...example,
    graph({ execute }) {
      return new StateGraph(state)
        .addNode('split', () => ({}))
        .addNode('save', async ({ key, source }: { key: string; source: ArtifactRef }) => {
          await execute({ role: 'publish', key, inputs: { source } });
          return { checks: 1 };
        })
        .addEdge(START, 'split')
        .addConditionalEdges('split', ({ source }) =>
          ['left', 'right'].map(key => new Send('save', { key, source })),
        )
        .addEdge('save', END);
    },
    complete(values) {
      expect(values.checks).toBe(2);
      return {
        status: 'verified',
        outputs: ['left', 'right'].map(key => ({
          key,
          role: 'publish',
          port: 'exported',
          name: key,
        })),
      };
    },
  });
  const { runId, status } = await start('fan-out');
  expect(status).toMatchObject({
    status: 'verified',
    executions: { entries: ['completed', 'completed'] },
    outputs: [{ name: 'left' }, { name: 'right' }],
  });
  const owner = open().binding(runId).owner;
  expect(await executeWorkflowHost({ ...owner, action: 'resume' })).toEqual(status);
}, 30_000);

it('recovers a final unmerged SQLite write from the workbench without repeating the node', async () => {
  const ran = vi.fn();
  const { start, open } = fixture({
    ...example,
    graph() {
      return new StateGraph(state)
        .addNode('finish', () => {
          ran();
          return { accepted: true };
        })
        .addEdge(START, 'finish')
        .addEdge('finish', END);
    },
    complete: values => ({ status: values.accepted ? 'completed' : 'aborted' }),
  });
  const put = SqliteSaver.prototype.put;
  const failure = vi.spyOn(SqliteSaver.prototype, 'put').mockImplementation(async function (
    this: SqliteSaver,
    ...args
  ) {
    if (args[1].channel_values.accepted) throw new Error('before commit');
    return put.apply(this, args);
  });
  try {
    await expect(start('last-write')).rejects.toThrow('before commit');
  } finally {
    failure.mockRestore();
  }
  const workspace = open();
  const id = handle(workspace.runs()[0]!);
  const app = new Workbench(workspace, grants);
  expect(await app.read(id, true)).toMatchObject({ phase: 'interrupted', canResume: true });
  await app.act(id, 'resume');
  expect(await app.read(id, true)).toMatchObject({ phase: 'completed', canResume: false });
  expect(ran).toHaveBeenCalledOnce();
});

it('can apply a recorded decision after a failure inside a node with consecutive interrupts', async () => {
  const failOnce = vi.fn().mockImplementationOnce(() => {
    throw new Error('fixture crash');
  });
  const { start, open } = fixture({
    ...example,
    graph({ confirm }) {
      return new StateGraph(state)
        .addNode('confirm', () => {
          const first = confirm(request);
          const second = confirm(request);
          failOnce();
          return { accepted: first && !second };
        })
        .addEdge(START, 'confirm')
        .addEdge('confirm', END);
    },
    complete: values => ({ status: values.accepted ? 'completed' : 'aborted' }),
  });
  const first = await start('two');
  const app = new Workbench(open(), grants);
  const id = handle(first.runId);
  const approval = first.status.approval!.id!;
  await app.act(id, 'decide', { approval, decision: 'approve', key: 'first' });
  const second = await app.read(id, true);
  expect(second.review?.approval).not.toBe(approval);
  expect(second.flow?.next).toEqual(['confirm']);
  expect(second.flow?.partial).toBe(false);
  await expect(
    app.act(id, 'decide', { approval: second.review!.approval, decision: 'reject', key: 'second' }),
  ).rejects.toThrow('fixture crash');
  const interrupted = await app.read(id, true);
  expect(interrupted.review).toBeUndefined();
  expect(interrupted).toMatchObject({
    phase: 'interrupted',
    decisionRecorded: true,
    canResume: true,
  });
  await app.act(id, 'resume');
  const done = await app.read(id, true);
  expect(done).toMatchObject({ phase: 'completed', outputs: [] });
  expect(done.delivery).toBeUndefined();
});

it('does not return or cache a delivery after cancellation inside the last graph node', async () => {
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => {
    signalReady = resolve;
  });
  let unlock!: () => void;
  const release = new Promise<void>(resolve => {
    unlock = resolve;
  });
  const complete = vi.fn(example.complete);
  const { start, workspace } = fixture({
    ...example,
    complete,
    graph({ execute }) {
      return new StateGraph(state)
        .addNode('publish', async ({ source }) => {
          const result = await execute({ role: 'publish', key: 'save/1', inputs: { source } });
          signalReady();
          await release;
          return { saved: result.outputs.exported!.digest, accepted: true, checks: 2 };
        })
        .addEdge(START, 'publish')
        .addEdge('publish', END);
    },
  });
  const submission = start('race');
  try {
    await Promise.race([ready, submission]);
    const owner = workspace.binding(workspace.runs()[0]!).owner;
    // The owner is still in the graph and holds the run lock.
    expect((await executeWorkflowHost({ ...owner, action: 'cancel' })).status).toBe(
      'cancel_needs_recovery',
    );
  } finally {
    unlock();
  }
  const { status } = await submission;
  expect(status.status).toBe('cancel_needs_recovery');
  const owner = workspace.binding(workspace.runs()[0]!).owner;
  expect((await executeWorkflowHost({ ...owner, action: 'cancel' })).status).toBe('cancelled');
  expect(status).not.toHaveProperty('delivery');
  expect(status).not.toHaveProperty('outputs');
  expect(status).toEqual((await start('race')).status);
  complete.mockImplementation(() => {
    throw new Error('Cancelled run has no deliverable');
  });
  const view = await new Workbench(workspace, grants).read(handle(owner.runId!), true);
  expect(view.phase).toBe('cancelled');
  expect(view.outputs).toEqual([]);
});

it('previews file-backed bindings without opening a file before dispatch', async () => {
  const { workspace, root } = fixture({
    ...example,
    bind(_parameters, assets) {
      assets.input({ path: 'rules.txt' }, 'rules');
      return { publish: save };
    },
  });
  const app = new Workbench(workspace, grants);
  const preset = (await app.dashboard()).presets[0]!;
  expect(preset.issue).toBeUndefined();
  expect(preset.bindings?.workers.publish?.runner).toBe('shell-exec');
  writeFileSync(join(root, 'rules.txt'), 'local rules');
  let id = '';
  await app.start('pack', preset.revision!, 'with-file', handle => {
    id = handle;
  });
  expect((await app.read(id, true)).phase).toBe('waiting_approval');
});

it('rejects untyped executable and port metadata before a public preview', async () => {
  for (const node of [
    { ...save, runner: { ...save.runner, version: { private: 'marker' } } },
    { ...save, inputs: { source: { kind: { private: 'marker' }, required: true } } },
  ]) {
    const { workspace } = fixture({
      ...example,
      bind: () => ({ publish: node as unknown as typeof save }),
    });
    const preset = (await new Workbench(workspace, grants).dashboard()).presets[0]!;
    expect(JSON.stringify(preset)).not.toContain('marker');
    expect(preset.issue).toBe('configuration');
  }
});

it('binds a custom evaluation role to the verifier interpreter and its input mount', () => {
  const { root, open } = fixture();
  const executable = join(root, 'interpreter');
  const workflow: RegisteredWorkflow = {
    ...example,
    bind(_parameters, assets) {
      const evalSpecDigest = assets.text(
        canonicalJson({
          verifierDigest: assets.text('verify'),
          testSetDigest: assets.text('test'),
          referenceOutputDigest: assets.text('expected'),
          compilerArgs: [],
          metric: 'checked',
          direction: 'maximize',
          aggregation: 'mean',
          toolchain: { version: 'test', verifierExecutable: executable },
        }),
      );
      return {
        score: {
          kind: 'exec',
          runner: evaluationRunner,
          inputs: { candidate: { kind: 'file', required: true } },
          outputs: { report: { kind: 'eval-report' } },
          outcomes: ['pass', 'reject'],
          config: {
            candidatePort: 'candidate',
            reportOutputPort: 'report',
            evalSpecDigest,
            passOutcome: 'pass',
            failOutcome: 'reject',
          },
        },
      };
    },
  };
  const registration = open([workflow]);
  const profile = registration.profile('pack');
  const describe = () =>
    taskDefinition({ ...profile, task: profile.task!, workflows: registration.workflows });
  writeFileSync(executable, 'first', { mode: 0o700 });
  const { descriptor, description } = describe();
  expect(description.tools[executable]).toMatch(/^[0-9a-f]{64}$/);
  const { steps } = descriptor;
  if (steps.kind !== 'registered') throw new Error('Expected registration');
  const ports = {
    sample: { kind: 'text', entry: false, mode: 'snapshot', roles: ['score', 'evaluate'] },
  } as const;
  expect(taskNode(steps.nodes.score!, 'score', ports).config.inputFiles).toMatchObject({
    task_sample: 'build/task/sample',
  });
  const extended = taskNode(save, 'evaluate', ports);
  expect(extended.config.inputFiles).toMatchObject({ task_sample: 'task/sample' });
  expect(() => taskNode(extended, 'evaluate', ports)).toThrow(/replace an existing/);
  writeFileSync(executable, 'second');
  const changed = describe();
  expect(changed.description.revision).not.toBe(description.revision);
  expect(templateBindings(changed.descriptor.steps).evaluator).not.toBe(
    templateBindings(steps).evaluator,
  );
});

it('does not compare two versions of the same evaluation executable at one path', async () => {
  const { root, policy, open } = fixture();
  const executable = join(root, 'copy');
  const node = { ...save, config: { ...save.config, executable } };
  const definition = { ...example, bind: () => ({ publish: node }) };
  writeFileSync(
    policy,
    JSON.stringify({ trustedExecution: [{ runner: node.runner, nodeDigest: digest(node) }] }),
  );
  const workspace = open([definition]);
  const app = new Workbench(workspace, grants);
  async function exported(version: string) {
    writeFileSync(executable, `#!/bin/sh\n# ${version}\nexec /bin/cp "$@"\n`, { mode: 0o700 });
    const { runId, status } = await workspace.write(writer => writer.submit('pack', version));
    const id = handle(runId);
    await app.act(id, 'decide', {
      approval: status.approval!.id!,
      decision: 'approve',
      key: version,
    });
    expect((await app.read(id, true)).phase).toBe('verified');
    return id;
  }
  const result = await app.compare(await exported('first'), await exported('second'));
  expect(result.same.evaluator).toBe(false);
  expect(result.delta).toBeUndefined();
  expect(result.trends).toBeUndefined();
});

it('shows registered worker bindings without publishing paths, prompts, or uncontrolled metadata', async () => {
  const { workspace, registry, policy, config } = fixture({
    ...example,
    bind: (_parameters, assets) => ({
      publish: generatorNode(
        { runner: 'codex', prompt: 'secret instructions', executable: process.execPath },
        'publish',
        'source',
        'exported',
        assets,
      ),
    }),
  });
  const app = new Workbench(workspace, grants);
  expect((await app.dashboard()).presets[0]?.issue).toBe('runner');
  writeFileSync(
    registry,
    JSON.stringify({
      pack: { policy, config, runners: { codex: { executable: process.execPath } } },
    }),
  );
  const preset = (await app.dashboard()).presets[0];
  expect(preset).toMatchObject({
    agent: true,
    bindings: { source: 'preset', workers: { publish: { runner: 'codex' } } },
  });
  expect(JSON.stringify(preset)).not.toContain('secret instructions');
  expect(JSON.stringify(preset)).not.toContain(process.execPath);
  expect(
    () =>
      new WorkflowRegistry([
        { ...example, nodeLabels: { review: JSON.parse('{"private":"marker"}') } },
      ]),
  ).toThrow();
});

it('[os-agent] keeps the owner review and the standard Agent approval independent', async () => {
  const { root, config, registry, policy, open } = fixture();
  const executable = join(realpathSync(root), 'codex');
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
cat source > exported
`,
    { mode: 0o700 },
  );
  const publish = (assets: TemplateAssets) =>
    generatorNode(
      { runner: 'codex', executable, prompt: 'Export the reviewed file.' },
      'publish',
      'source',
      'exported',
      assets,
    );
  const node = publish(new TemplateAssets({}));
  writeFileSync(
    policy,
    JSON.stringify({
      trustedExecution: [{ runner: node.runner, nodeDigest: digest(node) }],
      debugCredentials: { codex: { OPENAI_API_KEY: 'synthetic-noncredential' } },
    }),
  );
  writeFileSync(
    registry,
    JSON.stringify({
      pack: {
        policy,
        config,
        runners: { codex: { executable } },
        task: { inputs: { content: { kind: 'text', entry: true } } },
      },
    }),
  );
  const workspace = open([
    {
      ...example,
      bind: (_parameters, assets) => ({ publish: publish(assets) }),
      complete(values, { source }) {
        if (values.saved !== source.digest) throw new Error('Unexpected output');
        return {
          status: 'verified',
          outputs: [{ key: 'save/1', role: 'publish', port: 'exported' }],
        };
      },
    },
  ]);
  const { runId, status } = await workspace.write(writer =>
    writer.submit('pack', 'agent', {
      task: { inputs: { content: 'bound text' }, metadata: {} },
    }),
  );
  const id = handle(runId);
  const app = new Workbench(workspace, grants);
  expect((await app.read(id, true)).review).toMatchObject({ request });
  await app.act(id, 'decide', {
    approval: status.approval!.id!,
    decision: 'approve',
    key: 'review',
  });
  const paused = await app.read(id, true);
  expect(paused.review).toMatchObject({ agent: { prompt: 'Export the reviewed file.' } });
  expect(paused.executions?.entries).toEqual([]);
  expect(
    (await new Workbench(workspace, { ...grants, decide: false }).read(id, true)).review,
  ).toBeUndefined();
  await app.act(id, 'decide', {
    approval: paused.review!.approval,
    decision: 'approve',
    key: 'execute',
  });
  const done = await app.read(id, true);
  expect(done.phase).toBe('verified');
  expect((await app.artifact(id, done.outputs[0]!.digest, 1024)).toString()).toBe('bound text');
}, 30000);

it('keeps the evaluation scope separate from generator parameters when explicitly declared', async () => {
  const { config, workspace, start } = fixture({
    ...example,
    evaluation: parameters => ({ roles: ['publish'], conditions: { suite: parameters.suite } }),
    complete(values, evidence) {
      const result = example.complete(values, evidence);
      if (result.status !== 'verified') return result;
      const { strategy } = evidence.parameters;
      return {
        ...result,
        ratioMetric: {
          key: 'duration',
          label: 'Elapsed',
          unit: 'ms',
          direction: 'minimize',
          samples: {
            [strategy === 'fourth' ? 'unmatched' : 'private-sample']: strategy === 'first' ? 4 : 2,
          },
        },
      };
    },
  });
  const app = new Workbench(workspace, grants);
  async function delivered(key: string, suite: string) {
    const source = JSON.parse(readFileSync(config, 'utf8'));
    writeFileSync(config, JSON.stringify({ ...source, parameters: { strategy: key, suite } }));
    const { runId, status } = await start(key);
    const id = handle(runId);
    await app.act(id, 'decide', { approval: status.approval!.id!, decision: 'approve', key });
    return id;
  }
  const baseline = await delivered('first', 'same');
  const peer = await delivered('second', 'same');
  const different = await delivered('third', 'other');
  const unmatched = await delivered('fourth', 'same');
  const match = await app.compare(baseline, peer);
  expect(match.paired).toMatchObject({ ratio: 2, better: 1, tied: 0, worse: 0 });
  expect(JSON.stringify([match, await app.read(baseline, true)])).not.toContain('private-sample');
  const incomplete = await app.compare(baseline, unmatched);
  expect(incomplete.unmatched).toBe(true);
  expect(incomplete.delta).toBeUndefined();
  expect(incomplete.trends).toBeUndefined();
  expect(match.same).toMatchObject({ source: true, evaluator: true, definition: false });
  expect(match.trends).toHaveLength(2);
  expect(match.delta).toBe(0);
  const mismatch = await app.compare(baseline, different);
  expect(mismatch.same.evaluator).toBe(false);
  expect(mismatch.paired).toBeUndefined();
  expect(mismatch.delta).toBeUndefined();
  expect(mismatch.trends).toBeUndefined();
}, 15000);
