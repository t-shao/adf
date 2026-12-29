import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { FileLock, ReceiptStore } from '@adf/runtime/host';
import { expect, it, onTestFinished, vi } from 'vitest';
import { repairKey } from '../../../examples/bug-triage/graph.mjs';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { explorationSubmitter } from '../../../examples/compiler-opt/submitter.mjs';
import { handle } from '../src/analysis/catalog.js';
import { baseView } from '../src/analysis/model.js';
import { saveView } from '../src/analysis/views.js';
import { TemplateAssets } from '../src/templates/assets.js';
import type { Dashboard, RunDetail, WorkflowPreview } from '../src/web/contracts.js';
import { inspectorRequest } from '../src/web/inspector.js';
import { client } from '../src/web/ui/client.js';
import { Workbench } from '../src/web/workbench.js';
import { executeWorkflowHost, WorkflowInspector } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';
import { sampleConfig, workflows } from './sample-workflows.js';

const grants = { run: true, decide: true, cancel: true, resume: true };
const readonly = { run: false, decide: false, cancel: false, resume: false };
function fixture(barrier = false) {
  const root = mkdtempSync(join(tmpdir(), 'adf-workbench-test-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const registry = join(root, 'profiles.json');
  const workspace = join(root, 'state');
  const config = join(root, 'recipe.yaml');
  const policy = join(root, 'policy.json');
  const copy = (input: string, output: string) => ({
    executable: '/bin/cp',
    args: [`{{input.${input}}}`, `{{output.${output}}}`],
  });
  const workflow = {
    template: 'bug-triage',
    budget: { maxIterations: 2 },
    input: { text: 'private diagnosis' },
    reproduce: barrier
      ? {
          executable: hostPython(),
          args: [
            '-I',
            '-c',
            [
              'import time',
              'from pathlib import Path',
              'Path("ready").touch()',
              'until = time.monotonic() + 20',
              'while not Path("continue").exists():',
              '    assert time.monotonic() < until',
              '    time.sleep(0.02)',
              'Path("reproduction").write_bytes(Path("source").read_bytes())',
            ].join('\n'),
          ],
        }
      : copy('source', 'reproduction'),
    diagnose: { runner: 'shell-exec', command: copy('reproduction', 'diagnosis') },
    fix: {
      runner: 'shell-exec',
      command: {
        executable: hostPython(),
        args: ['-I', '-c', 'from pathlib import Path\nPath("candidate").write_text("repaired")'],
      },
    },
    verify: { executable: '/bin/test', args: ['-s', '{{input.candidate}}'] },
  };
  const nodes = bugTriageExecutionNodes(workflow, new TemplateAssets({}));
  writeFileSync(config, JSON.stringify(sampleConfig(workflow)));
  writeFileSync(
    policy,
    JSON.stringify({
      trustedExecution: Object.values(nodes).map(node => ({
        runner: node.runner,
        nodeDigest: computeCanonicalDigest(node),
      })),
    }),
  );
  writeFileSync(
    registry,
    JSON.stringify({
      repair: { title: '修复表格', description: '核对结果', config, policy },
      inactive: { config: 'missing.yaml', policy },
    }),
  );
  return { root, registry, workspace, policy, config };
}

async function serve(app: Workbench, dispatch = inspectorRequest) {
  const token = randomUUID();
  const server = createServer((request, response) => {
    void dispatch(request, response, { hosts: [host], token, workbench: app });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origin = `http://${host}`;
  onTestFinished(async () => {
    server.close();
    await once(server, 'close');
  });
  const url = `${origin}/api/workspace`;
  const headers = { 'x-adf-session-token': token };
  const get = (path = '') => fetch(url + path, { headers });
  const post = (path: string, body: object, from = origin) =>
    fetch(url + path, {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/json',
        ...(from ? { origin: from } : {}),
      },
      body: JSON.stringify(body),
    });
  const dashboard = async (): Promise<Dashboard> => (await get()).json();
  return { origin, url, get, post, dashboard, token };
}

it('serves the compiled browser dependency graph without exposing host modules', async () => {
  const url = new URL('../dist/web/inspector.js', import.meta.url);
  const built: typeof import('../src/web/inspector.js') = await import(url.href);
  const { workspace, registry } = fixture();
  const { origin } = await serve(
    new Workbench(new Workspace(workspace, registry, true, workflows), readonly),
    built.inspectorRequest,
  );
  const files = new Set(['/ui/app.js']);
  for (const path of files) {
    const response = await fetch(origin + path);
    expect(response.status, path).toBe(200);
    const script = await response.text();
    for (const [, specifier] of script.matchAll(/from ['"]([^'"]+)['"]/g)) {
      expect(specifier).toMatch(/^\./);
      files.add(new URL(specifier!, response.url).pathname);
    }
  }
  expect(files.has('/labels.js')).toBe(true);
  expect((await fetch(`${origin}/templates/registry.js`)).status).toBe(404);
});

it('does not initialize a read-only directory or dispatch invalid, stale or unauthorized work', async () => {
  const { root, workspace, registry, policy, config } = fixture();
  expect(() => new Workspace(workspace, registry, false, workflows)).toThrow();
  expect(existsSync(workspace)).toBe(false);
  const state = new Workspace(workspace, registry, true, workflows);
  const host = await serve(new Workbench(state, grants));
  expect((await fetch(host.url)).status).toBe(403);
  expect((await host.post('/learning', {})).status).toBe(405);
  const learning = await serve(new Workbench(state, { ...readonly, memory: true }));
  expect((await learning.dashboard()).access).toBe('read');
  expect((await learning.post('/learning', { directory: root })).status).toBe(400);
  expect((await learning.post('/learning', {})).status).toBe(200);
  expect((await learning.post('/feedback', {})).status).toBe(405);
  expect((await learning.post('/rsi/change', {})).status).toBe(405);
  const observer = await serve(new Workbench(state, { ...readonly, memory: true, rsi: true }));
  expect((await observer.dashboard()).access).toBe('read');
  expect((await observer.post('/rsi/change', {})).status).toBe(400);
  expect((await observer.post('/rsi/validate', {})).status).toBe(405);
  expect((await observer.post('/rsi/decide', {})).status).toBe(405);
  expect((await learning.post('/learning', {}, '')).status).toBe(403);
  const page = await fetch(host.origin);
  expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
  expect(await page.text()).toContain('/ui/app.js');
  expect((await fetch(`${host.origin}/ui/app.js.map`)).status).toBe(404);
  expect((await fetch(`${host.origin}/api/workflow/status`)).status).toBe(404);
  const data = await host.dashboard();
  expect(data.runs).toStrictEqual([]);
  expect(data.presets[0]).toMatchObject({
    title: '修复表格',
    limit: 2,
    agent: false,
    input: 'embedded',
  });
  expect(data.presets[1]).not.toHaveProperty('revision');
  expect(data.presets[1]?.issue).toBe('configuration');
  expect(JSON.stringify(data)).not.toContain(root);
  expect(JSON.stringify(data)).not.toContain('private diagnosis');
  const start = { key: randomUUID(), profile: 'repair', revision: data.presets[0]!.revision };
  expect((await host.post('/runs', start, '')).status).toBe(403);
  expect((await host.post('/runs', start, 'https://other.invalid')).status).toBe(403);
  expect((await host.post('/runs', { ...start, config: 'extra' })).status).toBe(400);
  expect((await host.post('/runs', { ...start, revision: 'stale' })).status).toBe(409);
  expect((await host.post('/runs', { ...start, profile: 'unknown' })).status).toBe(400);
  expect((await host.post('/runs', { ...start, profile: 'a'.repeat(1024) })).status).toBe(400);
  const before = readFileSync(policy, 'utf8');
  writeFileSync(policy, `${before}\n`);
  expect(await (await host.post('/runs', start)).json()).toEqual({ error: 'stale' });
  writeFileSync(policy, before);
  const template = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...template, input: { path: 'private-file' } }));
  expect(await (await host.post('/runs', start)).json()).toEqual({ error: 'stale' });
  const changed = await host.dashboard();
  expect(changed.presets[0]?.input).toBe('file');
  expect(JSON.stringify(changed)).not.toContain('private-file');
  writeFileSync(
    config,
    JSON.stringify({
      ...template,
      parameters: {
        ...template.parameters,
        fix: {
          runner: 'codex',
          executable: join(root, 'private-runner'),
          prompt: 'Repair the input.',
        },
      },
    }),
  );
  expect((await host.dashboard()).presets[0]?.issue).toBe('runner');
  expect(state.runs()).toStrictEqual([]);
  const id = 'a'.repeat(64);
  symlinkSync(registry, join(workspace, 'bindings', id));
  expect(() => state.binding(id)).toThrow();
  expect((await host.dashboard()).runs).toStrictEqual([]);
  expect(readdirSync(join(workspace, 'runs'))).toStrictEqual([]);
});

it('refreshes withdrawn presets in an open workspace before accepting a new run', async () => {
  const { workspace, registry } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const host = new Workbench(state, grants);
  const preset = (await host.dashboard()).presets[0]!;
  writeFileSync(registry, '{}');
  expect((await host.dashboard()).presets).toEqual([]);
  await expect(host.start('repair', preset.revision!, randomUUID(), vi.fn())).rejects.toThrow();
  expect(state.runs()).toEqual([]);
});

it.each(['config', 'policy', 'registry'] as const)(
  'refuses a %s edit between registration and dispatch',
  async field => {
    const files = fixture();
    const state = new Workspace(files.workspace, files.registry, true, workflows);
    const host = new Workbench(state, grants);
    const preset = (await host.dashboard()).presets[0]!;
    // The registration callback runs after the durable receipt is claimed, before any node executes.
    const start = state.write(writer =>
      writer.submit('repair', randomUUID(), {
        revision: preset.revision!,
        accepted() {
          const file = files[field];
          writeFileSync(file, field === 'registry' ? '{}' : `${readFileSync(file, 'utf8')}\n`);
        },
      }),
    );
    await expect(start).rejects.toThrow('Profile changed before dispatch');
    expect(state.runs()).toHaveLength(1);
    expect(readdirSync(join(files.workspace, 'runs'))).toStrictEqual([]);
  },
);

it('keeps a registered but uninitialized run visible, without duplicating it after startup fails', async () => {
  const { workspace, registry, config } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const template = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...template, input: { path: 'missing-input' } }));
  const client = await serve(new Workbench(state, grants));
  const profile = (await client.dashboard()).presets[0]!;
  const body = { profile: profile.name, revision: profile.revision, key: randomUUID() };
  const accepted = await client.post('/runs', body);
  expect(accepted.status).toBe(202);
  const { id } = await accepted.json();
  const dashboard = await client.dashboard();
  expect(dashboard.runs).toMatchObject([{ id, phase: 'unavailable', missingState: true }]);
  expect(JSON.stringify(dashboard)).not.toContain('missing-input');
  expect((await client.post('/runs', body)).status).toBe(409);
  expect(state.runs()).toHaveLength(1);
});

it('tracks explicit independent reruns across readers without guessing or replaying a different source', async () => {
  const { workspace, registry } = fixture();
  const profiles = JSON.parse(readFileSync(registry, 'utf8'));
  writeFileSync(registry, JSON.stringify({ ...profiles, other: profiles.repair }));
  const state = new Workspace(workspace, registry, true, workflows);
  const app = await serve(new Workbench(state, grants));
  const profile = (await app.dashboard()).presets.find(item => item.name === 'repair')!;
  const original = await state.write(writer => writer.submit('repair', randomUUID()));
  const source = handle(original.runId);
  const body = {
    profile: 'repair',
    revision: profile.revision,
    key: randomUUID(),
    rerunOf: source,
  };
  expect((await app.post('/runs', { ...body, rerunOf: original.runId })).status).toBe(400);
  expect((await app.post('/runs', { ...body, rerunOf: '1'.repeat(24) })).status).toBe(404);
  expect((await app.post('/runs', { ...body, profile: 'other' })).status).toBe(400);
  expect((await app.post('/runs', { ...body, round: 1 })).status).toBe(400);
  expect(state.runs()).toHaveLength(1);
  const response = await app.post('/runs', body);
  expect(response.status).toBe(202);
  const { id } = await response.json();
  expect(id).not.toBe(source);
  const reader = await serve(
    new Workbench(new Workspace(workspace, registry, false, workflows), readonly),
  );
  await vi.waitFor(
    async () =>
      expect((await reader.dashboard()).runs.find(run => run.id === id)).toMatchObject({
        rerunOf: source,
        phase: 'waiting_approval',
      }),
    { timeout: 5000 },
  );
  const child = await (await reader.get(`/runs/${id}`)).json();
  expect(child.rerunOf).toBe(source);
  expect(child.origin).toBeUndefined();
  expect(JSON.stringify(child)).not.toContain(original.runId);
  expect((await reader.post('/runs', body)).status).toBe(405);
  expect(await (await app.post('/runs', body)).json()).toEqual({ id });
  expect(
    (await app.post('/runs', { key: body.key, profile: body.profile, revision: body.revision }))
      .status,
  ).toBe(409);
  expect(state.runs()).toHaveLength(2);
  const childId = state.runs().find(current => handle(current) === id)!;
  writeFileSync(join(workspace, 'bindings', `${childId}.rerun`), childId);
  expect(await (await reader.get(`/runs/${id}`)).json()).not.toHaveProperty('rerunOf');
  expect((await reader.dashboard()).runs.every(run => !run.rerunOf)).toBe(true);
});

it('loads both histories via HTTP for a comparable pair without disclosing artifacts', async () => {
  const { workspace, registry } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const reader = await serve(
    new Workbench(new Workspace(workspace, registry, false, workflows), readonly),
  );
  const run = async () => {
    const { runId, status } = await state.write(writer => writer.submit('repair', randomUUID()));
    await state.write(writer =>
      writer.decide(runId, status.approval!.id!, 'approve', randomUUID()),
    );
    return handle(runId);
  };
  const left = await run();
  const right = await run();
  const response = await reader.get(`/runs/${left}/compare/${right}`);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).not.toHaveProperty('delta');
  expect(result.trends).toHaveLength(2);
  for (const series of result.trends) {
    expect(series.metrics).toEqual([{ key: 'passed', node: 'verify', label: '验证通过' }]);
    expect(series.points).toEqual([{ round: 1, metrics: { passed: 1 }, selected: true }]);
  }
  expect(JSON.stringify(result)).not.toMatch(
    /private diagnosis|checkpoint_id|recipe.yaml|outputs|approval/,
  );
}, 15000);

it('resumes a durable decision after interruption without exposing the old approval', async () => {
  const { workspace, registry } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const { runId, status } = await state.write(writer => writer.submit('repair', randomUUID()));
  if (!('approval' in status) || !status.approval?.id) throw new Error('Expected review');
  const { id: approval, value } = status.approval;
  const { dataDir } = state.binding(runId).owner;
  const manifest = JSON.parse(readFileSync(join(dataDir, 'workflow-manifest.json'), 'utf8'));
  const watching = new Workbench(state, grants);
  const reads = vi.spyOn(WorkflowInspector.prototype, 'read');
  try {
    expect((await watching.dashboard()).runs[0]?.phase).toBe('waiting_approval');
    expect((await watching.dashboard()).runs[0]?.phase).toBe('waiting_approval');
    expect(reads).toHaveBeenCalledTimes(1);
    const owner = FileLock.tryAcquire(join(dataDir, 'host.lock'));
    if (!owner) throw new Error('Expected an idle run');
    try {
      expect((await watching.dashboard()).runs[0]?.phase).toBe('pending');
      expect(await watching.read(handle(runId), false)).not.toHaveProperty('review');
    } finally {
      owner.release();
    }
    expect((await watching.dashboard()).runs[0]?.phase).toBe('waiting_approval');
  } finally {
    reads.mockRestore();
  }
  // Simulate the writer exiting between the decision receipt and graph resume.
  const receipts = new ReceiptStore(join(dataDir, 'receipts.sqlite'));
  try {
    receipts.recordDecision(
      {
        key: runId,
        inputDigest: computeCanonicalDigest({
          ...value,
          artifact: { role: 'diagnose', key: repairKey({ runId }, 'diagnose'), port: 'diagnosis' },
        }),
        manifestDigest: computeCanonicalDigest(manifest),
      },
      approval,
      'approve',
    );
  } finally {
    receipts.close();
  }

  expect((await watching.dashboard()).runs[0]).toMatchObject({
    phase: 'interrupted',
    decisionRecorded: true,
  });
  const single = new Workbench(state.binding(runId).owner, grants);
  const standalone = await serve(single);
  expect((await standalone.get('/workflows')).status).toBe(404);
  expect(await single.singleStatus()).not.toHaveProperty('approval');
  expect(await single.read('current', false)).not.toHaveProperty('review');
  const client = await serve(new Workbench(state, grants));
  const [summary] = (await client.dashboard()).runs;
  expect(summary).toMatchObject({ phase: 'interrupted', decisionRecorded: true });
  const path = `/runs/${summary!.id}`;
  const view = await (await client.get(path)).json();
  expect(view.canResume).toBe(true);
  expect(view).not.toHaveProperty('review');
  expect(
    (await client.post(`${path}/decide`, { key: randomUUID(), approval, decision: 'reject' }))
      .status,
  ).toBe(409);
  expect((await client.post(`${path}/resume`, {})).status).toBe(200);
  const completed: RunDetail = await (await client.get(`${path}/history`)).json();
  expect(completed.phase).toBe('verified');
  expect(completed.flow?.steps.filter(step => step.nodes.includes('review'))).toMatchObject([
    { reviewed: true, intervalMs: expect.any(Number) },
  ]);
  expect((await client.post(`${path}/resume`, {})).status).toBe(409);
}, 10000);

it('shares the stdio ledger, restricts approval and returns only the verified run output', async () => {
  const { workspace, registry, policy } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const host = await serve(new Workbench(state, grants));
  const reader = await serve(
    new Workbench(new Workspace(workspace, registry, false, workflows), readonly),
  );
  const profile = (await host.dashboard()).presets[0]!;
  expect(profile.workflow).toBe('bug-triage');
  expect(profile.bindings).toMatchObject({
    source: 'preset',
    limit: 2,
    workers: {
      diagnose: { runner: 'shell-exec' },
      fix: { runner: 'shell-exec' },
    },
  });
  expect(JSON.stringify(profile.bindings)).not.toMatch(/private diagnosis|executable|args/);
  const anonymous = await fetch(`${reader.url}/workflows`);
  expect(anonymous.status).toBe(403);
  const previews: WorkflowPreview[] = await (await reader.get('/workflows')).json();
  expect(new Set(previews.map(item => item.id))).toEqual(new Set(['bug-triage', 'compiler-opt']));
  expect(JSON.stringify(previews)).not.toMatch(
    /private diagnosis|checkpoint_id|recipe.yaml|nodeDigest|token=/,
  );
  expect(state.runs()).toHaveLength(0);
  const input = { profile: profile.name, revision: profile.revision, key: randomUUID() };
  expect((await reader.post('/runs', input)).status).toBe(405);
  const accepted = await host.post('/runs', input);
  expect(accepted.status).toBe(202);
  const { id } = await accepted.json();
  expect(id).toMatch(/^[a-f0-9]{24}$/);
  const path = `/runs/${id}`;
  const read = async (): Promise<RunDetail> => (await host.get(`${path}/history`)).json();
  await vi.waitFor(
    async () => expect((await host.dashboard()).runs[0]?.phase).toBe('waiting_approval'),
    { timeout: 5000 },
  );
  const view = await read();
  const review = view.review;
  if (!review || !('artifact' in review)) throw new Error('Missing pending diagnosis');
  const file = `${path}/artifact/${review.artifact}`;
  expect(view.activity).toBe('确认诊断');
  expect(view.flow).toMatchObject({
    ...previews.find(item => item.id === profile.workflow)!.definition,
    partial: false,
    paused: true,
    next: ['review'],
    steps: [{ nodes: ['__start__'] }, { nodes: ['reproduce'] }, { nodes: ['diagnose'] }],
  });
  expect(view.trend).toBeUndefined();
  expect(view.flow?.bindings?.source).toBe('run');
  expect(view.flow?.bindings?.workers.fix?.inputs).toContainEqual({
    name: 'previous',
    kind: 'file',
    optional: true,
  });
  expect(view.flow?.bindings?.workers.verify).toMatchObject({
    inputs: [{ name: 'candidate', kind: 'file' }],
    outputs: [],
  });
  expect(JSON.stringify(view.flow)).not.toMatch(/private diagnosis|checkpoint_id|approvalId/);
  expect((await (await host.post('/runs', input)).json()).id).toBe(id);
  expect(state.runs()).toHaveLength(1);
  expect(JSON.stringify(view)).not.toContain(state.runs()[0]);
  expect((await reader.dashboard()).access).toBe('read');
  expect(await (await reader.get(path)).json()).not.toHaveProperty('review');
  expect((await reader.get(file)).status).toBe(404);
  expect((await host.get(`${path}/artifact/${'0'.repeat(64)}`)).status).toBe(404);
  const received = await host.get(file);
  expect(received.headers.get('content-disposition')).toContain('attachment');
  expect(await received.text()).toBe('private diagnosis');
  const decide = { key: randomUUID(), approval: review.approval, decision: 'approve' };
  expect((await reader.post(`${path}/decide`, decide)).status).toBe(405);
  expect((await reader.post(`${path}/cancel`, {})).status).toBe(405);
  expect((await host.post(`${path}/resume`, {})).status).toBe(409);
  expect((await host.post(`${path}/decide`, { ...decide, approval: 'stale' })).status).toBe(409);
  const legacy = FileLock.tryAcquire(join(workspace, 'stdio-owner.lock'));
  try {
    expect((await host.dashboard()).access).toBe('busy');
    expect(await read()).not.toHaveProperty('review');
    expect((await host.get(file)).status).toBe(404);
    expect(await (await host.post(`${path}/decide`, decide)).json()).toEqual({ error: 'busy' });
    expect((await host.post('/runs', { ...input, key: randomUUID() })).status).toBe(409);
  } finally {
    legacy?.release();
  }
  expect((await host.post(`${path}/decide`, decide)).status).toBe(200);
  expect((await host.post(`${path}/decide`, decide)).status).toBe(409);
  const result = await read();
  expect(result.phase).toBe('verified');
  expect(result.history?.partial).toBe(false);
  expect(result.flow?.steps.find(step => step.nodes.includes('review'))?.reviewed).toBe(true);
  expect(result).not.toHaveProperty('review');
  expect(result.flow?.steps.map(step => step.nodes)).toEqual([
    ['__start__'],
    ['reproduce'],
    ['diagnose'],
    ['review'],
    ['fix'],
    ['verify'],
  ]);
  expect(result.flow?.next).toEqual([]);
  expect(result.trend?.points).toEqual([
    {
      round: 1,
      metrics: { passed: 1 },
      selected: true,
    },
  ]);
  expect(result.outputs).toHaveLength(1);
  const artifact = `${path}/artifact/${result.outputs[0]!.digest}`;
  expect(await (await reader.get(artifact)).text()).toBe('repaired');
  expect((await host.get(file)).status).toBe(404);
  expect((await host.post(`${path}/cancel`, {})).status).toBe(409);
  expect((await host.dashboard()).runs[0]?.phase).toBe('verified');
  writeFileSync(policy, `${readFileSync(policy, 'utf8')}\n`);
  expect((await host.dashboard()).runs[0]?.phase).toBe('unavailable');
  expect((await host.get(artifact)).ok).toBe(false);
}, 15000);

it('advances independent stdio processes past a shared barrier and fences a competing writer', () => {
  const { registry, workspace } = fixture(true);
  const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const run = spawnSync(
    hostPython(),
    [
      file('../../../clients/conformance/parallel_runs.py'),
      process.execPath,
      file('../../../examples/bug-triage/host.mjs'),
      registry,
      workspace,
    ],
    { encoding: 'utf8', timeout: 40000 },
  );
  expect(run.status, run.stderr).toBe(0);
}, 45000);

it('reuses the committed verifier when the host exits before the graph checkpoint', async () => {
  const { registry, workspace } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const result = await state.write(writer => writer.submit('repair', randomUUID()));
  const { owner } = state.binding(result.runId);
  const approval = result.status.approval?.id;
  if (!approval) throw new Error('Missing approval');
  const finish = ReceiptStore.prototype.finishProcess;
  const interrupted = vi
    .spyOn(ReceiptStore.prototype, 'finishProcess')
    .mockImplementation(function (this: ReceiptStore, binding, record, output) {
      finish.call(this, binding, record, output);
      if (output && typeof output === 'object' && 'outcome' in output && output.outcome === 'pass')
        throw new Error('Lost verifier reply');
    });
  try {
    await expect(
      state.write(writer => writer.decide(result.runId, approval, 'approve', randomUUID())),
    ).rejects.toThrow();
  } finally {
    interrupted.mockRestore();
  }
  const recovered = await executeWorkflowHost({ ...owner, action: 'resume' });
  expect(recovered.status).toBe('verified');
  expect(recovered.executions.entries).toEqual(Array(4).fill('completed'));
}, 10000);

it('keeps named base views and personal copies independent, respects origin and never dispatches a run', async () => {
  const { registry, workspace } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const base = saveView(workspace, baseView);
  const reader = await serve(new Workbench(state, readonly));
  expect((await reader.post('/views', { view: baseView })).status).toBe(405);
  const editor = await serve(new Workbench(state, { ...readonly, views: true }));
  expect((await editor.post('/views', { view: baseView }, 'https://other.invalid')).status).toBe(
    403,
  );
  expect((await editor.post('/views', { view: { ...baseView, script: 'test' } })).status).toBe(400);
  const copy = await (await editor.post('/views', { view: baseView })).json();
  expect(copy.personal).toBe(true);
  expect(copy.id).not.toBe(base.id);
  expect((await reader.dashboard()).views).toEqual([base, copy]);
  expect(state.runs()).toEqual([]);
});

it('refreshes only changed rows and falls back to full data after another tab advances', async () => {
  const { workspace, registry } = fixture();
  const app = new Workbench(new Workspace(workspace, registry, true, workflows), readonly);
  const { origin, token, dashboard } = await serve(app);
  const first = { id: 'one', title: 'first', phase: 'verified' } as const;
  const second = { ...first, id: 'two' };
  const data: Dashboard = {
    single: false,
    access: 'read',
    grants: readonly,
    presets: [],
    runs: [first, second],
  };
  vi.spyOn(app, 'dashboard').mockResolvedValue(data);
  const http = globalThis.fetch;
  const payloads: unknown[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const response = await http(new URL(String(url), origin), init);
    payloads.push((await response.clone().json()).runs);
    return response;
  });
  try {
    const tab = client(token);
    const other = client(token);
    const signal = new AbortController().signal;
    expect(await tab.dashboard(signal)).toEqual(data);
    data.access = 'busy';
    expect(await tab.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toBeNull();
    const changed = { ...first, title: 'changed' };
    data.runs = [second, changed];
    expect(await tab.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toEqual([1, changed]);
    data.runs = [changed];
    expect(await tab.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toEqual([1]);
    expect(await other.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toEqual([changed]);
    expect(await tab.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toBeNull();
    data.runs = [first, changed];
    expect(await other.dashboard(signal)).toEqual(data);
    expect(await tab.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toEqual([first, changed]);
    data.runs = [];
    expect(await tab.dashboard(signal)).toEqual(data);
    expect(payloads.at(-1)).toEqual([]);
    expect(await dashboard()).toEqual(data);
  } finally {
    fetch.mockRestore();
  }
});

it('caches closed summaries starting on the first refresh, and invalidates when source records change', async () => {
  const { workspace, registry } = fixture();
  const state = new Workspace(workspace, registry, true, workflows);
  const { runId, status } = await state.write(writer => writer.submit('repair', randomUUID()));
  await state.write(writer => writer.decide(runId, status.approval!.id!, 'reject', randomUUID()));
  const inspect = vi.spyOn(WorkflowInspector.prototype, 'read');
  try {
    const app = new Workbench(state, readonly);
    expect((await app.dashboard()).runs[0]?.phase).toBe('rejected');
    await app.dashboard();
    expect(inspect).toHaveBeenCalledTimes(1);
    const marker = join(state.binding(runId).owner.dataDir, 'workflow-manifest.json');
    writeFileSync(marker, '{}');
    expect((await app.dashboard()).runs[0]?.phase).toBe('unavailable');
    expect(inspect).toHaveBeenCalledTimes(2);
  } finally {
    inspect.mockRestore();
  }
});

it('launches built-out explorations or submits externally without registering a queued task', async () => {
  const { workspace, registry, config, policy } = fixture();
  writeFileSync(
    registry,
    JSON.stringify({ repair: { config, policy, task: { explore: ['artifact'], evidence: true } } }),
  );
  const state = new Workspace(workspace, registry, true, workflows);
  const parent = await state.write(writer => writer.submit('repair', 'parent'));
  await state.write(writer =>
    writer.decide(parent.runId, parent.status.approval!.id!, 'approve', 'review'),
  );
  const path = `/runs/${handle(parent.runId)}`;
  const launch = `${path}/explore`;
  const request = { key: randomUUID(), mode: 'artifact', round: 1, budget: { rounds: 1 } };
  const queued = vi.fn(async () => 'queued' as const);
  const disabled = await serve(new Workbench(state, grants, queued));
  expect((await disabled.post(launch, request)).status).toBe(405);
  const access = { ...readonly, explore: true };
  const external = await serve(new Workbench(state, access, queued));
  expect((await external.post(launch, { ...request, runId: parent.runId })).status).toBe(400);
  expect(
    (await external.post(launch, { ...request, guidance: { text: 'not permitted' } })).status,
  ).toBe(400);
  expect((await external.post(launch, { ...request, mode: 'state' })).status).toBe(400);
  expect((await external.post(launch, { ...request, budget: { rounds: 3 } })).status).toBe(400);
  expect(queued).not.toHaveBeenCalled();
  expect(await (await external.post(launch, request)).json()).toEqual({ queued: true });
  expect(queued).toHaveBeenCalledWith({
    runId: parent.runId,
    round: 1,
    mode: 'artifact',
    budget: { rounds: 1 },
    idempotencyKey: `web/v1/${request.key}`,
  });
  expect(state.runs()).toHaveLength(1);
  const entry = new URL('../../../examples/autonomous-runs/host.mjs', import.meta.url);
  const local = await serve(
    new Workbench(
      state,
      access,
      explorationSubmitter(
        ['--allow-explore', '--data-dir', workspace, '--registry', registry],
        entry.href,
      ),
    ),
  );
  const submitted = await local.post(launch, request);
  expect(submitted.status).toBe(202);
  const child = await submitted.json();
  expect(child.id).toMatch(/^[0-9a-f]{24}$/);
  expect(child.id).not.toBe(handle(parent.runId));
  await vi.waitFor(
    async () => {
      const row = (await local.dashboard()).runs.find(item => item.id === child.id);
      expect(row).toMatchObject({
        phase: 'waiting_approval',
        activity: '确认诊断',
        origin: { mode: 'artifact', parent: handle(parent.runId), round: 1 },
      });
    },
    { timeout: 8000 },
  );
  expect(await (await local.post(launch, request)).json()).toEqual(child);
  expect(state.runs()).toHaveLength(2);
}, 25000);

it('serves registered histories as read-only instances without creating a local binding', async () => {
  const { workspace, registry } = fixture();
  const state = await Workspace.open(workspace, registry, true, workflows);
  const history = {
    key: 'private-reference',
    title: 'Report',
    workflow: 'external',
    graph: { nodes: { sample: {} }, edges: [] },
    steps: [{ nodes: ['sample'], round: 1 }],
    next: [],
    partial: false,
  };
  const histories = [history, { ...history, key: 'other' }];
  const host = await serve(
    new Workbench(state, { ...grants, explore: true, guidance: true }, undefined, [], {
      histories,
    }),
  );
  const { runs, presets } = await host.dashboard();
  expect(runs).toHaveLength(2);
  expect(presets.map(preset => preset.name)).toEqual(['repair', 'inactive']);
  const id = runs[0]!.id;
  const path = `/runs/${id}`;
  expect((await fetch(host.url + path)).status).toBe(403);
  expect(await (await host.get(path)).json()).not.toHaveProperty('flow');
  expect(await (await host.get(`${path}/history`)).json()).toMatchObject({
    flow: { steps: history.steps },
    recording: { state: 'finished' },
    outputs: [],
    canCancel: false,
    canResume: false,
  });
  const result = await (await host.get(`${path}/compare/${runs[1]!.id}`)).json();
  expect(result).toMatchObject({ same: { source: null, evaluator: null }, left: { id } });
  expect(JSON.stringify(result)).not.toContain('private-reference');
  expect((await host.get(`${path}/compare/${'a'.repeat(24)}`)).status).toBe(404);
  expect((await host.get(`${path}/artifact/${'a'.repeat(64)}`)).status).toBe(404);
  for (const action of ['decide', 'resume', 'cancel', 'suggest', 'explore']) {
    expect((await host.post(`${path}/${action}`, {})).status).toBe(405);
  }
  expect(
    (
      await host.post('/runs', {
        key: randomUUID(),
        profile: 'repair',
        revision: presets[0]!.revision,
        rerunOf: id,
      })
    ).status,
  ).toBe(400);
  const other = await serve(new Workbench(state, readonly));
  expect((await other.get(path)).status).toBe(404);
  expect((await other.dashboard()).runs).toEqual([]);
  expect(state.runs()).toEqual([]);
  expect(readdirSync(join(workspace, 'runs'))).toEqual([]);
});
