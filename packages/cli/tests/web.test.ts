import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startWebServer } from '../src/index.js';

let directory: string;
let web: Awaited<ReturnType<typeof startWebServer>>;
let origin: string;
let sequence = 0;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-web-'));
  web = await startWebServer({ dataDir: directory });
  origin = `http://127.0.0.1:${web.port}`;
});
afterEach(async () => {
  await web.close();
  rmSync(directory, { recursive: true, force: true });
});

function rpc(
  method: string,
  params: Record<string, unknown> = {},
  options: { token?: string; origin?: string } = { token: web.sessionToken, origin },
) {
  return fetch(`${origin}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token === undefined ? {} : { 'X-ADF-Session-Token': options.token }),
      ...(options.origin === undefined ? {} : { Origin: options.origin }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
  });
}

it('binds only loopback and authenticates every API including blobs', async () => {
  expect(web.server.address()).toMatchObject({ address: '127.0.0.1' });
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(
      `${origin}/api/rpc`,
      {
        method: 'POST',
        headers: { Host: 'untrusted.example', 'X-ADF-Session-Token': web.sessionToken },
      },
      response => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on('error', reject);
    request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'inspect' }));
  });
  expect(badHost).toBe(403);
  for (const method of ['inspect', 'cancel', 'preview', 'compare']) {
    expect((await rpc(method, {}, {})).status).toBe(403);
    expect((await rpc(method, {}, { token: 'wrong', origin })).status).toBe(403);
  }
  for (const method of [
    'cancel',
    'fork',
    'submit',
    'decide_gate',
    'abort_iteration',
    'recheck_recovery',
    'retry_step',
    'blob.put',
  ]) {
    expect((await rpc(method, {}, { token: web.sessionToken })).status).toBe(403);
    expect(
      (await rpc(method, {}, { token: web.sessionToken, origin: 'https://foreign.example' }))
        .status,
    ).toBe(403);
  }
  for (const method of ['run', 'fork']) {
    expect((await rpc(method, { runMode: 'production' })).status).toBe(403);
    expect((await rpc(method, { runMode: 'invalid' })).status).toBe(403);
  }
  expect((await rpc('blob.put', { sourcePath: '/tmp/secret' })).status).toBe(403);
  expect((await rpc('blob.get', { digest: '0'.repeat(64) })).status).toBe(403);
  const response = await rpc('blob.put', {
    contentBase64: Buffer.from('safe text').toString('base64'),
  });
  expect(response.status).toBe(200);
  const stored = (await response.json()) as { result: { digest: string } };
  const url = `${origin}/api/blobs/${stored.result.digest}`;
  expect((await fetch(url)).status).toBe(403);
  expect((await fetch(url, { headers: { 'X-ADF-Session-Token': 'wrong' } })).status).toBe(403);
  const download = await fetch(url, { headers: { 'X-ADF-Session-Token': web.sessionToken } });
  expect(download.status).toBe(200);
  expect(download.headers.get('x-content-type-options')).toBe('nosniff');
  expect(download.headers.get('content-disposition')).toContain('attachment');
  expect(await download.text()).toBe('safe text');
});

async function blobPreview(bytes: Buffer) {
  const stored = await rpc('blob.put', { contentBase64: bytes.toString('base64') });
  expect(stored.status).toBe(200);
  const payload = await stored.json();
  expect(payload.error).toBeUndefined();
  const response = await fetch(`${origin}/api/blobs/${payload.result.digest}/preview`, {
    headers: { 'X-ADF-Session-Token': web.sessionToken },
  });
  expect(response.status).toBe(200);
  return response.json();
}

it('preserves multibyte UTF-8 in bounded blob previews while rejecting binary artifacts', async () => {
  const line = `${'中'.repeat(77)}OK`;
  const log = Buffer.from(`${line}\n`.repeat(100));
  expect(log.length).toBe(23400);
  expect(log.subarray(0, 16 * 1024).toString('utf8')).toMatch(/\uFFFD$/);
  expect(await blobPreview(log)).toStrictEqual({
    text: Array.from({ length: 70 }, () => line).join('\n'),
    truncated: true,
    binary: false,
  });

  // Redaction expands this complete artifact beyond the display byte limit.
  const expanded = Buffer.from(`SECRET=x\n${'中'.repeat(5458)}`);
  expect(expanded.length).toBeLessThanOrEqual(16 * 1024);
  expect(await blobPreview(expanded)).toStrictEqual({
    text: `SECRET=[redacted]\n${'中'.repeat(5455)}`,
    truncated: true,
    binary: false,
  });

  const malformedBoundary = Buffer.concat([
    Buffer.alloc(16 * 1024 - 2, 'a'),
    Buffer.from([0xe0, 0x80, 0x80]),
  ]);
  for (const bytes of [Buffer.from([0, 1, 2]), Buffer.from([0xe4, 0xb8]), malformedBoundary]) {
    expect(await blobPreview(bytes)).toStrictEqual({
      text: 'Binary artifact — use authenticated download.',
      truncated: true,
      binary: true,
    });
  }
});

it('preserves literal replacement characters in valid UTF-8 blob previews', async () => {
  const log = 'log: literal replacement \uFFFD OK';
  const bytes = Buffer.from(log);
  expect(bytes.length).toBe(31);
  expect(await blobPreview(bytes)).toStrictEqual({ text: log, truncated: false, binary: false });

  // The last complete character at the post-redaction byte limit is literal U+FFFD.
  const suffix = `${'a'.repeat(16363)}\uFFFD`;
  expect(await blobPreview(Buffer.from(`SECRET=x\n${suffix}z`))).toStrictEqual({
    text: `SECRET=[redacted]\n${suffix}`,
    truncated: true,
    binary: false,
  });
});

it('classifies ASCII DEL as a binary artifact', async () => {
  expect(await blobPreview(Buffer.from([0x41, 0x7f, 0x42]))).toStrictEqual({
    text: 'Binary artifact — use authenticated download.',
    truncated: true,
    binary: true,
  });
});

it('validates UTF-8 completion bytes beyond the preview boundary without inspecting unrelated bytes', async () => {
  const limit = 16 * 1024;
  const prefix = (lastBytes: number) => Buffer.from(`line\n${'a'.repeat(limit - 5 - lastBytes)}`);
  for (const bytes of [
    Buffer.concat([prefix(1), Buffer.from([0xf0, 0xff])]),
    Buffer.concat([prefix(2), Buffer.from([0xe4, 0xb8, 0x41])]),
    Buffer.concat([prefix(1), Buffer.from([0xf0, 0x9f, 0x98])]),
  ]) {
    expect(await blobPreview(bytes)).toStrictEqual({
      text: 'Binary artifact — use authenticated download.',
      truncated: true,
      binary: true,
    });
  }
  for (const bytes of [
    Buffer.concat([prefix(1), Buffer.from('😀')]),
    Buffer.concat([prefix(0), Buffer.from([0xff])]),
    Buffer.concat([prefix(4), Buffer.from('😀'), Buffer.from([0xff])]),
    Buffer.concat([prefix(2), Buffer.from([0xe4, 0xb8, 0xad, 0xff])]),
  ]) {
    expect(await blobPreview(bytes)).toStrictEqual({
      text: 'line',
      truncated: true,
      binary: false,
    });
  }
});

it('serves the four panels with CSP and safe DOM rendering and delegates read commands', async () => {
  const page = await fetch(origin);
  const html = await page.text();
  expect(html).toContain('Trajectory / Loop');
  expect(html).toContain('Envelope preview / Diff');
  expect(html).toContain('Checkpoint / Controlled EvalGate');
  expect(html).toContain('Human Gate / Controls');
  expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
  const script = await (await fetch(`${origin}/app.js`)).text();
  expect(script).toContain("history.replaceState(null, '', location.pathname)");
  expect(script).toContain('sessionStorage');
  expect(script).toContain('textContent');
  expect(html + script).not.toContain('innerHTML');
  const result = await (await rpc('inspect')).json();
  expect(result).toMatchObject({ result: { runs: [] } });
  for (const [method, params] of [
    ['events', { runId: 'missing', afterEventSeq: 0 }],
    ['preview', { runId: 'missing', mode: 'recorded', attemptId: 'missing' }],
    [
      'compare',
      { baselineRunId: 'missing', proposedRunId: 'missing', experimentSpecDigest: '0'.repeat(64) },
    ],
  ] as const) {
    const response = await rpc(method, params);
    expect(await response.json()).toMatchObject({ error: { data: { code: 'run_not_found' } } });
  }
});

it('drives resumable forks, envelopes, gate decisions and stale operations through HTTP', async () => {
  const { bundleFor, router } = await import('../../runtime/tests/fixtures/workflow.js');
  const draftBundle = bundleFor({
    route: router(undefined, 'auto'),
    gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] },
    next: router(),
  });
  async function result<T>(method: string, params: Record<string, unknown>) {
    const response = await rpc(method, params);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { result: T; error?: unknown };
    expect(payload.error).toBeUndefined();
    return payload.result;
  }
  await result('run', {
    runId: 'source',
    idempotencyKey: 'source',
    bundle: draftBundle,
    parameters: { route: { score: 12 } },
    entryArtifacts: {},
  });
  type Inspect = import('@adf/protocol').InspectRunResult;
  const state = await result<Inspect>('inspect', { runId: 'source' });
  expect(state.run.runMode).toBe('debug');
  expect(state.openGates).toHaveLength(1);
  expect(JSON.stringify(state)).not.toContain('launch_token');
  expect(JSON.stringify(state)).not.toContain('workspace_path');
  const attempt = state.trajectory.attempts[0]!;
  expect(
    await result('preview', { runId: 'source', mode: 'recorded', attemptId: attempt.attemptId }),
  ).toMatchObject({ status: 'compiled' });
  const checkpoint = Object.values(state.checkpoints).find(item => item.resumable)!;
  expect(
    await result('preview', {
      mode: 'draft',
      sourceRunId: 'source',
      checkpointId: checkpoint.checkpointId,
      draftBundle,
      targetNodeId: 'next',
    }),
  ).toMatchObject({ status: 'pending_bindings' });
  await result('fork', {
    newRunId: 'fork',
    sourceRunId: 'source',
    checkpointId: checkpoint.checkpointId,
    draftBundle,
    idempotencyKey: 'fork',
    runMode: 'debug',
  });
  const fork = await result<Inspect>('inspect', { runId: 'fork' });
  expect(fork.run.runMode).toBe('debug');
  const gate = fork.openGates[0]!;
  const decision = {
    runId: 'fork',
    actorId: 'web',
    idempotencyKey: 'gate',
    decisionId: 'decision',
    gateInstanceId: gate.gateInstanceId,
    bindingDigest: gate.bindingDigest,
    outcome: 'pass',
  };
  const first = await result('decide_gate', decision);
  expect(await result('decide_gate', decision)).toStrictEqual(first);
  expect(
    await (
      await rpc('decide_gate', { ...decision, idempotencyKey: 'stale', decisionId: 'stale' })
    ).json(),
  ).toMatchObject({ error: { data: { code: 'stale_conflict', kernelCode: 'stale_gate' } } });
  const after = await result<Inspect>('inspect', { runId: 'fork' });
  const activation = after.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
  if (!('activationId' in activation)) {
    throw new Error('Missing activation');
  }
  const preview = await result<{ envelopeDigest: string }>('preview', {
    mode: 'activation',
    runId: 'fork',
    targetActivationId: activation.activationId,
  });
  await result('submit', {
    runId: 'fork',
    actorId: 'web',
    idempotencyKey: 'submit',
    targetActivationId: activation.activationId,
    expectedEnvelopeDigest: preview.envelopeDigest,
  });
  const page = await result<{ events: { eventSeq: number }[]; nextCursor: number }>('events', {
    runId: 'fork',
    afterEventSeq: fork.headEventSeq,
  });
  expect(page.events.every(event => event.eventSeq > fork.headEventSeq)).toBe(true);
  const comparison = await result<{ comparable: boolean; reasons: string[] }>('compare', {
    experimentSpecDigest: '0'.repeat(64),
    baselineRunId: 'source',
    proposedRunId: 'fork',
  });
  expect(comparison).toMatchObject({ comparable: false, reasons: ['invalid_experiment_spec'] });
  await result('cancel', { runId: 'source', actorId: 'web', idempotencyKey: 'cancel' });
  expect((await result<Inspect>('inspect', { runId: 'source' })).run.status).toBe('cancelled');
});

it('redacts known and unknown host paths without collapsing distinct paths', async () => {
  const { redact } = await import('../src/web/server.js');
  const values = [
    '/Volumes/disk/review-only/work',
    '/Users/example/Work Area/review-only/work',
    '/tmp/dir-a/codex',
    '/tmp/dir-b/codex',
  ];
  const result = redact(values, [{ path: '/tmp', label: '[tmpdir]' }]) as string[];
  expect(result[0]).not.toContain('/Volumes/');
  expect(result[1]).not.toContain('/Users/');
  expect(result[1]).not.toContain('Work Area');
  expect(result[2]).toBe('[tmpdir]/dir-a/codex');
  expect(result[3]).toBe('[tmpdir]/dir-b/codex');
  expect(redact(values.slice(2), [])).not.toEqual([result[2], result[2]]);
  const unknown = redact(values.slice(2), []) as string[];
  expect(unknown[0]).not.toBe(unknown[1]);
  expect(
    redact('/Volumes/Work Area/repo/src/a', [
      { path: '/Volumes/Work Area/repo', label: '[repo:test]' },
    ]),
  ).toBe('[repo:test]/src/a');
  const siblingAndKeys = redact(
    {
      '/Volumes/secret/key-path': '/tmp/project two/file.cpp',
    },
    [{ path: '/tmp/project', label: '[repo:one]' }],
  ) as Record<string, string>;
  const redactedKeys = Object.keys(siblingAndKeys);
  expect(redactedKeys[0]).not.toContain('/Volumes/');
  expect(Object.values(siblingAndKeys)[0]).not.toContain('[repo:one]');
});

it('does not mark a losing fork candidate as a former incumbent', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function recordIncumbentChange('),
    script.indexOf('async function events()'),
  );
  const result = runInNewContext(`
    const incumbentStates = new Map();
    const incumbentChanges = new Map();
    ${logic}
    recordIncumbentChange({ kind: 'RunInitialized', forkRestored: { loopActivations: {
      loop: { loopActivationId: 'loop', incumbentIndex: 0, candidates: [{}] }
    } } });
    recordIncumbentChange({ kind: 'LoopCandidateRecorded', loopActivationId: 'loop',
      nextIncumbentIndex: 0, candidate: { recordedEventSeq: 9, recordedSourceRunId: 'fork' } });
    recordIncumbentChange({ kind: 'LoopCandidateRecorded', loopActivationId: 'loop',
      nextIncumbentIndex: 2, candidate: { recordedEventSeq: 10, recordedSourceRunId: 'fork' } });
    JSON.stringify(incumbentChanges.get('loop'));
  `);
  expect(JSON.parse(result)).toStrictEqual([
    { index: 2, recordedEventSeq: 10, recordedSourceRunId: 'fork' },
  ]);
});

it('renders frozen gate bindings and invokes their preview and download actions', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function renderControls()'),
    script.indexOf('function cacheRunSummary('),
  );
  const actual = runInNewContext(`
    const parent = { replaceChildren() {}, childElementCount: 1 };
    const currentRun = 'source';
    const digest = 'a'.repeat(64);
    const state = {
      run: { status: 'running' },
      openGates: [{ gateInstanceId: 'gate', bindingDigest: 'frozen', bindings: [
        { consumerPort: 'diagnosis', ref: { id: 'diagnosis-file', kind: 'file', digest } }
      ] }],
      frames: {}, factsSummary: { activations: {} }
    };
    const rendered = [];
    const actions = [];
    function element() { return parent; }
    function append() { return parent; }
    function facts(_parent, data) { rendered.push(data); }
    function field() { return {}; }
    function button(_parent, label, action) {
      if (['Preview', 'Download'].includes(label)) action();
    }
    function diagnostics(digest) { actions.push(['preview', digest]); }
    function download(digest) { actions.push(['download', digest]); }
    ${logic}
    renderControls();
    JSON.stringify({ rendered, actions });
  `);
  expect(JSON.parse(actual)).toStrictEqual({
    rendered: [
      { Binding: 'frozen' },
      { Port: 'diagnosis', Artifact: 'diagnosis-file', Kind: 'file', Digest: 'a'.repeat(64) },
    ],
    actions: [
      ['preview', 'a'.repeat(64)],
      ['download', 'a'.repeat(64)],
    ],
  });
});

it('refreshes recovery state on an unchanged event head and retains round summaries', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const eventLogic = script.slice(
    script.indexOf('async function events()'),
    script.indexOf('function fieldDiff('),
  );
  const inspectLogic = script.slice(
    script.indexOf('function cacheRunSummary('),
    script.indexOf('function renderRuns()'),
  );
  const actual = await runInNewContext(`
    (async () => {
      let currentRun = 'run';
      let refreshing = false;
      let cursor = 12;
      let inspectedHead = 12;
      let now = 10000;
      const Date = { now: () => now };
      let lastInspectAt = 6000;
      let state = { run: { status: 'completed' }, executionsSummary: [{ phase: 'running' }] };
      let runs = [{ runId: 'run', headEventSeq: 12 }];
      const runSummaries = new Map();
      let inspections = 0;
      let recovery = false;
      const next = {
        run: { runId: 'run', status: 'completed', runMode: 'debug', headEventSeq: 12 },
        headEventSeq: 12,
        trajectory: { loops: [{ nodeId: 'search', startedIterations: 2, maxIterations: 4,
          incumbent: { iteration: 2, objectiveScore: 13 } }] },
        executionsSummary: [{ phase: 'needs_recovery' }],
        checkpoints: {},
      };
      function rpc(method) {
        if (method === 'events') return { headEventSeq: 12, nextCursor: 12, hasMore: false, events: [] };
        inspections++;
        return next;
      }
      function value() { return ''; }
      function element() { return { replaceChildren() {}, value: '', childElementCount: 0 }; }
      function renderRuns() {}
      function renderTrajectory() {
        recovery = state.executionsSummary.some(item => item.phase === 'needs_recovery');
      }
      function renderControls() {}
      let editableCheckpoint;
      ${inspectLogic}
      ${eventLogic}
      await events();
      const before = inspections;
      now = 11000;
      await events();
      now = 16000;
      await events();
      return JSON.stringify({ before, inspections, recovery, label: runLabel(runs[0]), summary: runSummaries.get('run') });
    })()
  `);
  expect(JSON.parse(actual)).toStrictEqual({
    before: 0,
    inspections: 2,
    recovery: true,
    label: 'run · completed · debug · seq 12 · Rounds search: 2/4 · Incumbent search: round 2 / 13',
    summary: { headEventSeq: 12, rounds: ['search: 2/4'], incumbent: ['search: round 2 / 13'] },
  });
});

it('renders fresh round and incumbent summaries for selected and unselected runs', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function cacheRunSummary('),
    script.indexOf('function recordIncumbentChange('),
  );
  const actual = await runInNewContext(`
    (async () => {
      let currentRun = 'first';
      let refreshingRuns = false;
      let runs = [];
      const runSummaries = new Map();
      const inspections = [];
      const renders = [];
      const select = {
        options: [],
        replaceChildren() {
          this.options = [];
        },
      };
      const other = { replaceChildren() {} };
      const snapshots = {
        first: snapshot('first', 12, 2, 2, 13),
        second: snapshot('second', 20, 3, 1, 10),
      };
      function snapshot(runId, headEventSeq, startedIterations, iteration, objectiveScore) {
        return {
          run: { runId, status: 'running', runMode: 'debug', headEventSeq },
          headEventSeq,
          trajectory: { loops: [{ nodeId: 'search', startedIterations, maxIterations: 4,
            incumbent: { iteration, objectiveScore } }] },
        };
      }
      function rpc(method, params) {
        if (!params) return { runs: Object.values(snapshots).map(item => item.run) };
        inspections.push(params.runId);
        return snapshots[params.runId];
      }
      function element(id) { return id === 'runs' ? select : other; }
      function value() { return ''; }
      function append(parent, tag, label) {
        const option = { label };
        parent.options.push(option);
        return option;
      }
      function events() {}
      let cursor;
      let inspectedHead;
      let lastInspectAt;
      let state;
      let reference;
      let lastEnvelope;
      let editableCheckpoint;
      let editReaders;
      const incumbentChanges = new Map();
      const incumbentStates = new Map();
      ${logic}
      function capture() {
        renders.push(select.options.map(option => ({ label: option.label, selected: option.selected })));
      }
      await refresh();
      capture();
      selectRun('second');
      await refresh();
      capture();
      snapshots.first = snapshot('first', 30, 4, 4, 18);
      runs = [snapshots.first.run, snapshots.second.run];
      renderRuns();
      capture();
      await refresh();
      capture();
      selectRun('first');
      await refresh();
      capture();
      return JSON.stringify({ inspections, renders });
    })()
  `);
  const initialFirst =
    'first · running · debug · seq 12 · Rounds search: 2/4 · Incumbent search: round 2 / 13';
  const second =
    'second · running · debug · seq 20 · Rounds search: 3/4 · Incumbent search: round 1 / 10';
  const updatedFirst =
    'first · running · debug · seq 30 · Rounds search: 4/4 · Incumbent search: round 4 / 18';
  const rows = (first: string, selected: boolean) => [
    { label: first, selected },
    { label: second, selected: !selected },
  ];
  expect(JSON.parse(actual)).toStrictEqual({
    inspections: ['first', 'second', 'first'],
    renders: [
      rows(initialFirst, true),
      rows(initialFirst, false),
      rows('first · running · debug · seq 30', false),
      rows(updatedFirst, false),
      rows(updatedFirst, true),
    ],
  });
});

async function runLaunchScenario(
  script: string,
  scenario: string,
  globals: Record<string, unknown>,
) {
  const { runInNewContext } = await import('node:vm');
  const logic = script.slice(
    script.indexOf('function append('),
    script.indexOf('function saveFile('),
  );
  const handlers = script.slice(
    script.indexOf("element('template').onchange"),
    script.indexOf("element('refresh').onclick"),
  );
  return runInNewContext(
    `
    (async () => {
      const nodes = new Map();
      function fakeNode(fragment = false) {
        return {
          fragment,
          dataset: {},
          children: [],
          value: '',
          textContent: '',
          disabled: false,
          files: [],
          append(node) { this.children.push(node); },
          replaceChildren(...nodes) {
            this.children = nodes.flatMap(node => node.fragment ? node.children : [node]);
          },
          addEventListener() {},
        };
      }
      const document = {
        createElement() { return fakeNode(); },
        createDocumentFragment() { return fakeNode(true); },
      };
      function element(id) {
        if (!nodes.has(id)) nodes.set(id, fakeNode());
        return nodes.get(id);
      }
      const value = id => element(id).value;
      const crypto = { randomUUID: () => 'test-run-id' };
      let metadata;
      let collectLaunch = null;
      let launchRevision = 0;
      function selectRun() {}
      async function refresh() {}
      function saveFile() {}
      ${logic}
      ${handlers}
      disableLaunch();
      await initializeLaunch();
      ${scenario}
    })()
  `,
    { TextEncoder, ...globals },
  );
}

it.each([
  { invalid: 'missing budget', error: 'budget: expected an object' },
  { invalid: 'null routerThreshold', error: 'routerThreshold: expected a finite number' },
])(
  'blocks stale template launch after a failed YAML import ($invalid) and recovers on valid selection or import',
  async ({ invalid, error }) => {
    const { renderTemplateYaml } = await import('../src/templates/index.js');
    const script = await (await fetch(`${origin}/app.js`)).text();
    const validYaml = renderTemplateYaml('bug-triage');
    const invalidYaml =
      invalid === 'missing budget'
        ? validYaml.replace(/^budget:\n(?:[ \t].*\n)+/m, '')
        : `${renderTemplateYaml('compiler-opt')}\nrouterThreshold: null\n`;
    const posts: unknown[] = [];
    async function api(path: string, body?: unknown) {
      if (path === '/api/templates/run') {
        posts.push(body);
        return {};
      }
      const response = await fetch(origin + path, {
        headers: {
          'Content-Type': 'application/json',
          'X-ADF-Session-Token': web.sessionToken,
          Origin: origin,
        },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error?.message ?? `HTTP ${response.status}`);
      return payload;
    }
    await expect(api('/api/templates/import', { yaml: invalidYaml })).rejects.toThrow(error);
    const actual = await runLaunchScenario(
      script,
      `
      const original = element('launchFields').children;
      async function importYaml(yaml) {
        element('importTemplate').value = 'template.yaml';
        element('importTemplate').files = [{ size: yaml.length, text: async () => yaml }];
        await element('importTemplate').onchange();
      }
      await importYaml(invalidYaml);
      const failed = {
        template: value('template'),
        disabled: element('start').disabled,
        formUnchanged: element('launchFields').children === original,
        readerCleared: collectLaunch === null,
        error: element('launchResult').textContent,
        file: value('importTemplate'),
      };
      // Invoke the handler directly, even though a browser would suppress a disabled click.
      await element('start').onclick();
      const blockedPosts = posts.length;
      element('template').value = 'bug-triage';
      await element('template').onchange();
      const selected = { disabled: element('start').disabled, template: collectLaunch().template };
      await importYaml(invalidYaml);
      await importYaml(validYaml);
      const imported = {
        disabled: element('start').disabled, template: value('template'),
        reader: collectLaunch().template, error: element('launchResult').textContent,
        file: value('importTemplate'),
      };
      await element('start').onclick();
      return JSON.stringify({ failed, blockedPosts, selected, imported });
    `,
      { api, posts, validYaml, invalidYaml },
    );
    expect(JSON.parse(actual)).toStrictEqual({
      failed: {
        template: 'compiler-opt',
        disabled: true,
        formUnchanged: true,
        readerCleared: true,
        error,
        file: '',
      },
      blockedPosts: 0,
      selected: { disabled: false, template: 'bug-triage' },
      imported: {
        disabled: false,
        template: 'bug-triage',
        reader: 'bug-triage',
        error: '',
        file: '',
      },
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      templateId: 'bug-triage',
      config: { template: 'bug-triage' },
    });
  },
);

it('validates imported YAML with the same configuration rules as the template compiler', async () => {
  const { runInNewContext } = await import('node:vm');
  const { stringify } = await import('yaml');
  const { expandTemplateConfig, parseTemplateYaml, renderTemplateYaml } = await import(
    '../src/templates/index.js'
  );
  const compiler = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const triage = parseTemplateYaml(renderTemplateYaml('bug-triage')) as Record<string, unknown>;
  const generator = compiler.generator as Record<string, unknown>;
  const reproduce = triage.reproduce as Record<string, unknown>;
  const script = await (await fetch(`${origin}/app.js`)).text();
  const validation = script.slice(
    script.indexOf('function launchObject('),
    script.indexOf('function disableLaunch('),
  );
  const cases = [
    { config: { ...compiler, routerThreshold: null }, error: 'routerThreshold' },
    { config: { ...compiler, routerThreshold: '10' }, error: 'routerThreshold' },
    { config: { ...compiler, runMode: 'production' }, error: 'runMode' },
    { config: { ...compiler, generator: { ...generator, timeoutMs: 0 } }, error: 'timeoutMs' },
    {
      config: { ...compiler, generator: { ...generator, permissions: 'invalid' } },
      error: 'permissions',
    },
    { config: { ...compiler, generator: { ...generator, memories: null } }, error: 'memories' },
    { config: { ...compiler, extraField: true }, error: 'unknown field' },
    { config: { ...triage, reproduce: { ...reproduce, timeoutMs: null } }, error: 'timeoutMs' },
  ];
  const importYaml = (yaml: string) =>
    fetch(`${origin}/api/templates/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ADF-Session-Token': web.sessionToken,
        Origin: origin,
      },
      body: JSON.stringify({ yaml }),
    });
  for (const { config, error } of cases) {
    const yaml = stringify(config);
    expect(() => expandTemplateConfig(yaml)).toThrow(error);
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, { config }),
    ).toThrow(error);
    const response = await importYaml(yaml);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain(error);
  }
  for (const config of [compiler, triage, { ...compiler, routerThreshold: 0 }]) {
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, { config }),
    ).not.toThrow();
    expect((await importYaml(stringify(config))).status).toBe(200);
  }
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, {
        config: { ...compiler, routerThreshold: value },
      }),
    ).toThrow('routerThreshold');
  }
  expect(() =>
    runInNewContext(
      validation +
        "\noptionalLaunchNumber({value: '', validity: {badInput: true}}, 'routerThreshold', undefined)",
    ),
  ).toThrow('routerThreshold');
  expect(
    runInNewContext(
      `${validation}\noptionalLaunchNumber({value: ''}, 'routerThreshold', undefined)`,
    ),
  ).toBeUndefined();
  expect(
    runInNewContext(
      `${validation}\noptionalLaunchNumber({value: '0'}, 'routerThreshold', undefined)`,
    ),
  ).toBe(0);
});

it('keeps newer experiments when older polls and compare launches resolve out of order', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function currentExperiment('),
    script.indexOf("element('template').onchange"),
  );
  const actual = await runInNewContext(`
    (async () => {
      function deferred() {
        let resolve;
        const promise = new Promise(done => {
          resolve = done;
        });
        return { promise, resolve };
      }
      let experiment;
      let compareEpoch = 0;
      let compareRequestSeq = 0;
      const pollingEpochs = new Set();
      let currentRun = 'old';
      const oldCompare = deferred();
      const oldStarted = deferred();
      const newDone = deferred();
      const pendingLaunch = deferred();
      const rendered = [];
      const parent = {
        replaceChildren() {
          rendered.length = 0;
        },
      };
      const proposalInput = () => ({ checkpointId: currentRun });
      const runPath = (_command, runId) => runId;
      const resultFor = (runId, status = 'running') => ({
        status, baselineRunId: runId + '-baseline', proposedRunId: runId + '-proposed',
        experimentSpecDigest: runId, proposal: { proposalId: runId },
        ...(status === 'complete' ? { comparison: { marker: runId } } : {}),
      });
      async function api(path) {
        if (path === 'pending') return pendingLaunch.promise;
        return resultFor(path, path === 'latest' ? 'complete' : 'running');
      }
      let newPolls = 0;
      async function rpc(method, params) {
        if (method === 'compare') {
          if (params.experimentSpecDigest === 'old') {
            oldStarted.resolve();
            return oldCompare.promise;
          }
          return { marker: params.experimentSpecDigest };
        }
        const name = experiment.runId;
        const status = name === 'old' || ++newPolls > 1 ? 'completed' : 'running';
        return { runs: ['baseline', 'proposed'].map(side => ({ runId: name + '-' + side, status })) };
      }
      const element = () => parent;
      const append = (_parent, _tag, text) => {
        rendered.push(text);
        return parent;
      };
      function button() {}
      function facts() {}
      function proposalTrace(_parent, proposal) { rendered.push('proposal:' + proposal.proposalId); }
      function renderComparison(_parent, comparison) {
        rendered.push('comparison:' + comparison.marker);
        if (comparison.marker === 'new') newDone.resolve();
      }
      async function guarded(callback) { await callback(); }
      ${logic}
      const old = startCompare();
      await oldStarted.promise;
      currentRun = 'new';
      await startCompare();
      const newWhileOld = { runId: experiment.runId, status: experiment.result.status };
      oldCompare.resolve({ marker: 'old' });
      await old;
      await newDone.promise;
      const afterOld = { runId: experiment.runId, status: experiment.result.status, rendered: [...rendered] };
      currentRun = 'pending';
      const pending = startCompare();
      currentRun = 'latest';
      await startCompare();
      pendingLaunch.resolve(resultFor('pending', 'complete'));
      await pending;
      return JSON.stringify({ newWhileOld, afterOld, latest: experiment.runId, rendered });
    })()
  `);
  expect(JSON.parse(actual)).toStrictEqual({
    newWhileOld: { runId: 'new', status: 'running' },
    afterOld: { runId: 'new', status: 'complete', rendered: ['comparison:new', 'proposal:new'] },
    latest: 'latest',
    rendered: ['comparison:latest', 'proposal:latest'],
  });
});

it('preserves executable paths and compiler parity in sanitized template YAML round trips', async () => {
  const { stringify } = await import('yaml');
  const { expandTemplateConfig, parseTemplateYaml, renderTemplateYaml } = await import(
    '../src/templates/index.js'
  );
  const { importTemplate } = await import('../src/web/launch.js');
  const executable = join(directory, 'agy');
  const compiler = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const triage = parseTemplateYaml(renderTemplateYaml('bug-triage')) as Record<string, unknown>;
  const config: Record<string, unknown> = {
    ...compiler,
    input: { path: join(directory, 'not-authorized') },
    generator: {
      runner: 'agy',
      executable,
      prompt: 'API_KEY=synthetic-secret',
      memories: [],
      permissions: 'workspace-write',
    },
  };
  const commandPath = join(directory, 'custom-command');
  const triageConfig: Record<string, unknown> = {
    ...triage,
    reproduce: { ...(triage.reproduce as object), executable: commandPath },
  };
  const request = async (action: string, body: unknown) => {
    const response = await fetch(`${origin}/api/templates/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ADF-Session-Token': web.sessionToken,
        Origin: origin,
      },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    expect(response.status, JSON.stringify(payload)).toBe(200);
    return payload;
  };
  const resolver = { readFile: () => new Uint8Array() };
  for (const template of [config, triageConfig]) {
    const imported = await request('import', { yaml: stringify(template) });
    const exported = await request('export', template);
    const roundTrip = parseTemplateYaml(exported.yaml);
    expect(roundTrip).toStrictEqual(imported);
    expect(() => expandTemplateConfig(imported, resolver)).not.toThrow();
    if (template.template === 'compiler-opt') {
      expect(imported.generator.executable).toBe(executable);
      expect(imported.generator.prompt).toBe('API_KEY=[redacted]');
      expect(imported.input).toStrictEqual({ path: '[unauthorized local path]' });
    } else {
      expect(imported.reproduce.executable).toBe(commandPath);
    }
  }
  const proposal = await request('export', {
    proposalId: 'proposal',
    baselineBundleDigest: 'a'.repeat(64),
    proposedBundleDigest: 'b'.repeat(64),
    targetChangeSummary: executable,
    evidenceRunIds: ['source'],
    evalSpecDigest: 'c'.repeat(64),
  });
  expect(proposal.yaml).not.toContain(executable);
  expect(proposal.yaml).toContain('[dataDir]');
  expect(() =>
    importTemplate({ yaml: renderTemplateYaml('compiler-opt') }, value => ({
      ...(value as object),
      routerThreshold: null,
    })),
  ).toThrow('routerThreshold: expected a finite number');
});

it('allows manual launch and export corrections without replacing the active form', async () => {
  const script = await (await fetch(`${origin}/app.js`)).text();
  const posts: { path: string; body: unknown }[] = [];
  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    posts.push({ path, body });
    return path.endsWith('/export') ? { yaml: 'exported' } : {};
  }
  const actual = await runLaunchScenario(
    script,
    `
    const originalReader = collectLaunch;
    const control = element('launchFields').children.find(node => node.textContent === 'Maximum iterations').children[0];
    function snapshot() {
      return { readerRetained: collectLaunch === originalReader, startDisabled: element('start').disabled,
        exportDisabled: element('exportTemplate').disabled, error: element('launchResult').textContent, posts: posts.length };
    }
    control.value = '0';
    await element('start').onclick();
    const invalidStart = snapshot();
    control.value = '4';
    await element('start').onclick();
    const correctedStart = snapshot();
    control.value = '0';
    await element('exportTemplate').onclick();
    const invalidExport = snapshot();
    control.value = '4';
    await element('exportTemplate').onclick();
    const correctedExport = snapshot();
    return JSON.stringify({ invalidStart, correctedStart, invalidExport, correctedExport });
  `,
    { api, posts },
  );
  const retained = { readerRetained: true, startDisabled: false, exportDisabled: false };
  expect(JSON.parse(actual)).toStrictEqual({
    invalidStart: {
      ...retained,
      error: 'budget.maxIterations: expected a positive integer',
      posts: 0,
    },
    correctedStart: { ...retained, error: 'Started studio-test-run', posts: 1 },
    invalidExport: {
      ...retained,
      error: 'budget.maxIterations: expected a positive integer',
      posts: 1,
    },
    correctedExport: { ...retained, error: '', posts: 2 },
  });
  expect(posts.map(post => post.path)).toStrictEqual([
    '/api/templates/run',
    '/api/templates/export',
  ]);
  expect(posts[0]?.body).toMatchObject({ config: { budget: { maxIterations: 4 } } });
  expect(posts[1]?.body).toMatchObject({ budget: { maxIterations: 4 } });
});

it('retains agent and shell generator edits independently across runner switches for launch and export', async () => {
  const script = await (await fetch(`${origin}/app.js`)).text();
  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  const posts: { path: string; body: unknown }[] = [];
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    posts.push({ path, body });
    return path.endsWith('/export') ? { yaml: 'exported' } : {};
  }
  const actual = await runLaunchScenario(
    script,
    `
    const defaults = metadata.templates[0].defaults;
    renderLaunch({ ...defaults, generator: { ...defaults.generator,
      model: 'initial-model', executable: '/initial/codex', timeoutMs: 2000 } });
    const generator = element('launchFields').children.find(node => node.children[0]?.textContent === 'Generator');
    function findLabel(node, text) {
      if (node.textContent === text) return node;
      for (const child of node.children) {
        const found = findLabel(child, text);
        if (found) return found;
      }
    }
    const control = title => findLabel(generator, title).children[0];
    const timeout = () => control('Timeout milliseconds (optional)');
    function switchRunner(next) {
      const runner = control('Runner');
      runner.value = next;
      runner.onchange();
    }
    control('Prompt / instructions').value = 'edited prompt';
    control('Item').value = 'edited memory';
    control('Model (optional)').value = 'edited-model';
    control('Trusted executable (optional)').value = '/edited/agent';
    control('Requested sandbox').value = 'read-only';
    timeout().value = '2500';
    switchRunner('agy');
    const agy = collectLaunch().generator;
    control('Trusted executable (optional)').value = '';
    timeout().value = 'unfinished';
    switchRunner('shell-exec');
    control('Executable').value = '/bin/cat';
    control('Item').value = 'edited argument';
    timeout().value = '3000';
    switchRunner('codex');
    const unfinishedTimeout = timeout().value;
    const unfinishedType = timeout().type;
    const unfinishedMode = timeout().inputMode;
    await element('start').onclick();
    const unfinishedStartError = element('launchResult').textContent;
    await element('exportTemplate').onclick();
    const unfinishedExportError = element('launchResult').textContent;
    const blockedPosts = posts.length;
    timeout().value = '';
    await element('start').onclick();
    await element('exportTemplate').onclick();
    switchRunner('shell-exec');
    await element('start').onclick();
    await element('exportTemplate').onclick();
    switchRunner('codex');
    control('Model (optional)').value = '';
    switchRunner('agy');
    switchRunner('codex');
    return JSON.stringify({
      agy,
      unfinishedTimeout,
      unfinishedType,
      unfinishedMode,
      unfinishedStartError,
      unfinishedExportError,
      blockedPosts,
      cleared: collectLaunch().generator,
    });
  `,
    { api, posts },
  );
  const agent = {
    runner: 'codex',
    prompt: 'edited prompt',
    memories: ['edited memory'],
    model: 'edited-model',
    permissions: 'read-only',
  };
  expect(JSON.parse(actual)).toStrictEqual({
    agy: {
      ...agent,
      runner: 'agy',
      executable: '/edited/agent',
      permissions: 'workspace-write',
      timeoutMs: 2500,
    },
    unfinishedTimeout: 'unfinished',
    unfinishedType: 'text',
    unfinishedMode: 'numeric',
    unfinishedStartError: 'timeoutMs: expected a finite number',
    unfinishedExportError: 'timeoutMs: expected a finite number',
    blockedPosts: 0,
    cleared: {
      runner: 'codex',
      prompt: 'edited prompt',
      memories: ['edited memory'],
      permissions: 'read-only',
    },
  });
  const shell = {
    runner: 'shell-exec',
    command: {
      executable: '/bin/cat',
      args: ['edited argument', '{{output.candidate}}'],
      timeoutMs: 3000,
    },
  };
  expect(posts.map(post => post.path)).toStrictEqual([
    '/api/templates/run',
    '/api/templates/export',
    '/api/templates/run',
    '/api/templates/export',
  ]);
  const generators = posts.map(post => {
    const body = post.body as { config?: { generator: unknown }; generator?: unknown };
    return body.config?.generator ?? body.generator;
  });
  // Compare the JSON payloads rather than objects from the VM's separate realm.
  expect(JSON.parse(JSON.stringify(generators))).toStrictEqual([agent, agent, shell, shell]);
});

it.each([
  { blocked: false, expectedError: 'No future fields changed' },
  { blocked: true, expectedError: 'Fork blocked: Fork creation failed' },
])(
  'continues polling the active experiment after a newer compare launch fails (fork_blocked=$blocked)',
  async ({ blocked, expectedError }) => {
    const { runInNewContext } = await import('node:vm');
    const script = await (await fetch(`${origin}/app.js`)).text();
    const logic = script.slice(
      script.indexOf('function currentExperiment('),
      script.indexOf("element('template').onchange"),
    );
    const actual = await runInNewContext(
      `
    (async () => {
      const active = { epoch: 1, runId: 'A', result: { status: 'running', baselineRunId: 'A-base',
        proposedRunId: 'A-proposed', experimentSpecDigest: 'A', proposal: { proposalId: 'A' } } };
      let experiment = active;
      let compareEpoch = 1;
      let compareRequestSeq = 1;
      const pollingEpochs = new Set();
      let currentRun = 'B';
      let resolveInspect;
      const firstInspect = new Promise(resolve => {
        resolveInspect = resolve;
      });
      let polls = 0;
      const sides = status => ({ runs: ['A-base', 'A-proposed'].map(runId => ({ runId, status })) });
      async function rpc(method) {
        if (method === 'compare') return { marker: 'A' };
        return ++polls === 1 ? firstInspect : sides('completed');
      }
      async function api() {
        if (blocked) return {
          status: 'fork_blocked', diagnostic: { message: 'Fork creation failed' },
          proposal: { proposalId: 'B' },
        };
        throw new Error('No future fields changed');
      }
      function format(diagnostic) { return diagnostic.message; }
      const proposalInput = () => ({ checkpointId: 'B' });
      const runPath = (_command, runId) => runId;
      const rendered = [];
      const parent = {
        replaceChildren() {
          rendered.length = 0;
        },
      };
      const element = () => parent;
      const append = (_parent, _tag, text) => {
        rendered.push(text);
        return parent;
      };
      function button(_parent, title) { if (title === "Retry same experiment") rendered.push(title); }
      function facts() {}
      function proposalTrace() {}
      function renderComparison(_parent, comparison) { rendered.push(comparison.marker); }
      async function guarded(callback) { await callback(); }
      ${logic}
      const inFlight = pollExperiment();
      let failure;
      try {
        await startCompare();
      } catch (error) {
        failure = error.message;
      }
      const afterFailure = { same: experiment === active, current: currentExperiment(active), epoch: compareEpoch,
        status: experiment.result.status };
      resolveInspect(sides('running'));
      await inFlight;
      await pollExperiment();
      const completed = experiment.result.status;
      const completedCard = [...rendered];
      let blockedCard = null;
      if (blocked) {
        // Once A is complete, a blocked B still gets its normal retry card.
        await startCompare();
        blockedCard = { status: experiment.result.status, epoch: compareEpoch, rendered: [...rendered] };
      }
      return JSON.stringify({ failure, afterFailure, polls, completed, rendered: completedCard, blockedCard });
    })()
  `,
      { blocked },
    );
    expect(JSON.parse(actual)).toStrictEqual({
      failure: expectedError,
      afterFailure: { same: true, current: true, epoch: 1, status: 'running' },
      polls: 2,
      completed: 'complete',
      rendered: ['A'],
      blockedCard: blocked
        ? {
            status: 'fork_blocked',
            epoch: 2,
            rendered: ['Fork blocked: Fork creation failed', 'Retry same experiment'],
          }
        : null,
    });
  },
);

it('rejects cleared or invalid checkpoint router thresholds before any proposal request', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function runPath('),
    script.indexOf("element('template').onchange"),
  );
  const actual = await runInNewContext(`
    (async () => {
      let currentRun = 'source';
      let editReaders = [];
      let editableCheckpoint;
      let experiment;
      let compareEpoch = 0;
      let compareRequestSeq = 0;
      const pollingEpochs = new Set();
      const requests = [];
      const control = { value: '10', validity: { badInput: false } };
      const parent = { replaceChildren() {} };
      const element = () => parent;
      const value = () => 'checkpoint';
      const group = () => parent;
      const field = () => control;
      function append() {}
      function facts() {}
      async function api(path, body) {
        if (path.includes('/editable?')) return {
          frozenEvalSpec: {}, nodes: [{ key: 'route-key', nodeId: 'route', graphId: 'body',
            runner: 'builtin:router', values: { routerThreshold: 10 } }],
        };
        requests.push({ path, body });
        return { previews: [], proposal: null };
      }
      ${logic}
      await loadEditable();
      const unchanged = proposalInput();
      const errors = [];
      for (const test of [
        { value: '', badInput: false },
        { value: '   ', badInput: false },
        { value: 'Infinity', badInput: false },
        { value: 'NaN', badInput: false },
        { value: '10', badInput: true },
      ]) {
        control.value = test.value;
        control.validity.badInput = test.badInput;
        for (const action of [previewProposal, startFork, startCompare]) {
          try {
            await action();
          } catch (error) {
            errors.push(error.message);
          }
        }
      }
      const blocked = requests.length;
      control.value = '0';
      control.validity.badInput = false;
      await previewProposal();
      return JSON.stringify({ unchanged, errors, blocked, requests });
    })()
  `);
  expect(JSON.parse(actual)).toStrictEqual({
    unchanged: { checkpointId: 'checkpoint', edits: {} },
    errors: Array(15).fill('Future router threshold: expected a finite number'),
    blocked: 0,
    requests: [
      {
        path: '/api/runs/source/proposal-preview',
        body: { checkpointId: 'checkpoint', edits: { 'route-key': { routerThreshold: 0 } } },
      },
    ],
  });
});

it('scrubs debug homes and credential tokens from YAML import and export without removing workflow keys', async () => {
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const defaults = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const credentialKeys = [
    'ADF_DEBUG_SERVICE_HOME',
    'adf_debug_other_home',
    'CODEX_HOME',
    'AGY_HOME',
    'refresh_token',
    'ID_TOKEN',
    'sessionToken',
    'bearer_token',
    'api_key',
    'api.key',
    'auth token',
    'access_token',
    'authToken',
    'password',
    'secret',
    'launch_token',
    'debug_credentials',
  ];
  const credentials = Object.fromEntries(
    credentialKeys.map((key, index) => [key, `private-value-${index}`]),
  );
  const inline = credentialKeys
    .map((key, index) => `${key}="private-inline-${index} more-private"`)
    .join('; ');
  const config = {
    ...defaults,
    parameters: {
      ...credentials,
      idempotencyKey: 'legitimate-key',
      testSet: 'legitimate-test-set',
      nested: [{ ...credentials, inline }],
    },
  };
  const request = async (action: string, body: unknown) => {
    const response = await fetch(`${origin}/api/templates/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ADF-Session-Token': web.sessionToken,
        Origin: origin,
      },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    return result;
  };
  const exported = await request('export', config);
  const imported = await request('import', { yaml: stringify(config) });
  const fromExport = parseTemplateYaml(exported.yaml);
  expect(fromExport).toStrictEqual(imported);
  expect(imported.parameters).toStrictEqual({
    idempotencyKey: 'legitimate-key',
    testSet: 'legitimate-test-set',
    nested: [{ inline: credentialKeys.map(key => `${key}=[redacted]`).join('; ') }],
  });
  expect(exported.yaml).not.toContain('private-value-');
  expect(exported.yaml).not.toContain('private-inline-');
  expect(exported.yaml).not.toContain('more-private');
  expect(imported.evalSpec).toHaveProperty('testSet');
});

it('rejects invalid template executable exports and lets frontend users correct the executable', async () => {
  const { runInNewContext } = await import('node:vm');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const { exportYaml } = await import('../src/web/launch.js');
  const config = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const generator = config.generator as Record<string, unknown>;
  const invalidConfig = { ...config, generator: { ...generator, executable: './bin/codex' } };
  const response = await fetch(`${origin}/api/templates/export`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-ADF-Session-Token': web.sessionToken,
      Origin: origin,
    },
    body: JSON.stringify(invalidConfig),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error.message).toContain('Invalid Codex configuration');
  expect(() => exportYaml(config, () => invalidConfig)).toThrow('Invalid Codex configuration');

  const script = await (await fetch(`${origin}/app.js`)).text();
  const validation = script.slice(
    script.indexOf('function launchObject('),
    script.indexOf('function disableLaunch('),
  );
  const triage = parseTemplateYaml(renderTemplateYaml('bug-triage')) as Record<string, unknown>;
  const invalidCases = [
    { config: invalidConfig, error: 'generator.executable' },
    {
      config: { ...config, generator: { ...generator, runner: 'agy', executable: 'codex' } },
      error: 'generator.executable',
    },
    {
      config: { ...config, generator: { ...generator, model: '-invalid' } },
      error: 'generator.model',
    },
    {
      config: {
        ...triage,
        reproduce: { ...(triage.reproduce as object), executable: './relative' },
      },
      error: 'reproduce.executable',
    },
  ];
  for (const test of invalidCases) {
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, { config: test.config }),
    ).toThrow(test.error);
  }
  for (const valid of [
    { ...config, generator: { ...generator, executable: 'codex' } },
    { ...config, generator: { ...generator, runner: 'agy', executable: 'agy' } },
    { ...config, generator: { ...generator, executable: '/custom/bin/codex' } },
    { ...triage, reproduce: { ...(triage.reproduce as object), executable: 'python3' } },
  ]) {
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, { config: valid }),
    ).not.toThrow();
  }

  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  const posts: { path: string; body: unknown }[] = [];
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    posts.push({ path, body });
    return { yaml: 'exported' };
  }
  const actual = await runLaunchScenario(
    script,
    `
    function findLabel(node, text) {
      if (node.textContent === text) return node;
      for (const child of node.children) {
        const found = findLabel(child, text);
        if (found) return found;
      }
    }
    const control = findLabel(element('launchFields'), 'Trusted executable (optional)').children[0];
    const reader = collectLaunch;
    control.value = './bin/codex';
    await element('start').onclick();
    await element('exportTemplate').onclick();
    const rejected = { posts: posts.length, error: element('launchResult').textContent,
      readerRetained: collectLaunch === reader, exportDisabled: element('exportTemplate').disabled };
    control.value = 'codex';
    await element('exportTemplate').onclick();
    return JSON.stringify({ rejected, corrected: { posts: posts.length, error: element('launchResult').textContent } });
  `,
    { api, posts },
  );
  expect(JSON.parse(actual)).toStrictEqual({
    rejected: {
      posts: 0,
      error: 'generator.executable: expected an absolute path or one of codex',
      readerRetained: true,
      exportDisabled: false,
    },
    corrected: { posts: 1, error: '' },
  });
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    path: '/api/templates/export',
    body: { generator: { executable: 'codex' } },
  });
});

function templateResponse(
  action: string,
  body: unknown,
  baseUrl = origin,
  token = web.sessionToken,
) {
  return fetch(`${baseUrl}/api/templates/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ADF-Session-Token': token, Origin: baseUrl },
    body: JSON.stringify(body),
  });
}

it('redacts the complete Bearer value after a credential assignment on YAML import and export', async () => {
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const { redact } = await import('../src/web/server.js');
  const config = {
    ...(parseTemplateYaml(renderTemplateYaml('compiler-opt')) as object),
    parameters: {
      notes:
        'auth_token: Bearer secret-xyz; refresh_token="Bearer other-opaque-value"; bearer_token=Bearer third-value',
    },
  };
  const expected = 'auth_token=[redacted]; refresh_token=[redacted]; bearer_token=[redacted]';
  expect(redact(config.parameters.notes, [], [], false)).toBe(expected);
  const imported = await templateResponse('import', { yaml: stringify(config) });
  expect(imported.status).toBe(200);
  const importedConfig = await imported.json();
  expect(importedConfig.parameters).toStrictEqual({ notes: expected });
  const exported = await templateResponse('export', config);
  expect(exported.status).toBe(200);
  const { yaml } = await exported.json();
  expect(parseTemplateYaml(yaml)).toStrictEqual(importedConfig);
  for (const secret of ['secret-xyz', 'other-opaque-value', 'third-value']) {
    expect(yaml).not.toContain(secret);
  }
});

it('scrubs configured and resolved Codex and AGY credential homes in template notes and diagnostics', async () => {
  const { mkdirSync, realpathSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const codexActual = join(directory, 'codex-credential-home');
  const agyActual = join(directory, 'agy-credential-home');
  mkdirSync(codexActual);
  mkdirSync(agyActual);
  const codexHome = join(directory, 'codex-home-alias');
  const agyHome = join(directory, 'agy-home-alias');
  symlinkSync(codexActual, codexHome);
  symlinkSync(agyActual, agyHome);
  const policyPath = join(directory, 'credential-policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [],
      debugCredentials: { codex: { CODEX_HOME: codexHome }, agy: { AGY_HOME: agyHome } },
    }),
  );
  const owner = await startWebServer({ dataDir: join(directory, 'credential-driver'), policyPath });
  const ownerOrigin = `http://127.0.0.1:${owner.port}`;
  try {
    const paths = [codexHome, realpathSync(codexHome), agyHome, realpathSync(agyHome)];
    const notes = paths.map(path => `home ${path}`).join('; ');
    const expected = paths.map(() => 'home [redacted credential]').join('; ');
    const config = {
      ...(parseTemplateYaml(renderTemplateYaml('compiler-opt')) as object),
      parameters: { notes },
    };
    const imported = await templateResponse(
      'import',
      { yaml: stringify(config) },
      ownerOrigin,
      owner.sessionToken,
    );
    expect(imported.status).toBe(200);
    const importedConfig = await imported.json();
    expect(importedConfig.parameters).toStrictEqual({ notes: expected });
    const exported = await templateResponse('export', config, ownerOrigin, owner.sessionToken);
    expect(exported.status).toBe(200);
    const { yaml } = await exported.json();
    expect(parseTemplateYaml(yaml)).toStrictEqual(importedConfig);
    for (const path of paths) expect(yaml).not.toContain(path);
    const headers = {
      'Content-Type': 'application/json',
      'X-ADF-Session-Token': owner.sessionToken,
      Origin: ownerOrigin,
    };
    const stored = await fetch(`${ownerOrigin}/api/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'blob.put',
        params: { contentBase64: Buffer.from(notes).toString('base64') },
      }),
    });
    const blob = await stored.json();
    expect(blob.error).toBeUndefined();
    const preview = await fetch(`${ownerOrigin}/api/blobs/${blob.result.digest}/preview`, {
      headers,
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ text: expected });
  } finally {
    await owner.close();
  }
});

it('rejects typoed or invalid template IDs on YAML export', async () => {
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const config = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  for (const template of ['compiler-typo', null, 42]) {
    const exported = await templateResponse('export', { ...config, template });
    expect(exported.status).toBe(400);
    expect((await exported.json()).error.message).toContain('template');
  }
});

it('rejects exports of launch configs missing template while allowing complete evolution proposals', async () => {
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const config = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  delete config.template;
  for (const response of [
    await templateResponse('export', config),
    await templateResponse('import', { yaml: stringify(config) }),
  ]) {
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain('template');
  }
  const proposal = {
    proposalId: 'unchanged-proposal',
    baselineBundleDigest: 'a'.repeat(64),
    proposedBundleDigest: 'b'.repeat(64),
    targetChangeSummary: 'Adjust future threshold',
    evidenceRunIds: ['source'],
    evalSpecDigest: 'c'.repeat(64),
  };
  for (const invalid of [
    { proposalId: 'partial', evidenceRunIds: ['source'] },
    { ...proposal, evidenceRunIds: [''] },
    { ...proposal, proposalId: '' },
  ]) {
    expect((await templateResponse('export', invalid)).status).toBe(400);
  }
  for (const field of ['baselineBundleDigest', 'proposedBundleDigest', 'evalSpecDigest']) {
    for (const digest of ['', 'short', 'A'.repeat(64)]) {
      const response = await templateResponse('export', { ...proposal, [field]: digest });
      expect(response.status, `${field}: ${digest}`).toBe(400);
    }
  }
  const exported = await templateResponse('export', proposal);
  expect(exported.status).toBe(200);
  expect(parseTemplateYaml((await exported.json()).yaml)).toStrictEqual(proposal);
});

it('accepts a relative verifier executable in Studio forms and YAML round trips', async () => {
  const { parseTemplateYaml, expandTemplateConfig } = await import('../src/templates/index.js');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  const exports: string[] = [];
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    const action = path.endsWith('/export') ? 'export' : 'import';
    const response = await templateResponse(action, body);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error.message);
    if (action === 'export') exports.push(result.yaml);
    return result;
  }
  const actual = await runLaunchScenario(
    script,
    `
    function findLabel(node, title) {
      if (node.textContent === title) return node;
      for (const child of node.children) {
        const found = findLabel(child, title);
        if (found) return found;
      }
    }
    const control = findLabel(element('launchFields'), 'Verifier executable').children[0];
    control.value = './bin/verifier';
    await element('exportTemplate').onclick();
    if (!exports.length) throw new Error(element('launchResult').textContent);
    const yaml = exports[0];
    element('importTemplate').files = [{ size: yaml.length, text: async () => yaml }];
    await element('importTemplate').onchange();
    return JSON.stringify({
      disabled: element('start').disabled, error: element('launchResult').textContent,
      verifier: collectLaunch().evalSpec.verifierExecutable,
    });
  `,
    { api, exports },
  );
  expect(JSON.parse(actual)).toStrictEqual({
    disabled: false,
    error: '',
    verifier: './bin/verifier',
  });
  expect(exports).toHaveLength(1);
  const config = parseTemplateYaml(exports[0]!);
  expect(config).toMatchObject({ evalSpec: { verifierExecutable: './bin/verifier' } });
  expect(() => expandTemplateConfig(config)).not.toThrow();
});

it('matches the AGY timeout bounds in frontend template validation', async () => {
  const { runInNewContext } = await import('node:vm');
  const { parseTemplateYaml, renderTemplateYaml, expandTemplateConfig } = await import(
    '../src/templates/index.js'
  );
  const config = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const generator = { ...(config.generator as object), runner: 'agy' };
  const script = await (await fetch(`${origin}/app.js`)).text();
  const validation = script.slice(
    script.indexOf('function launchObject('),
    script.indexOf('function disableLaunch('),
  );
  for (const timeoutMs of [500, 999, 1000.5, 900001]) {
    const invalid = { ...config, generator: { ...generator, timeoutMs } };
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, { config: invalid }),
    ).toThrow('generator.timeoutMs: expected an integer between 1000 and 900000');
    expect(() => expandTemplateConfig(invalid)).toThrow();
  }
  for (const timeoutMs of [1000, 900000]) {
    const valid = { ...config, generator: { ...generator, timeoutMs } };
    expect(() =>
      runInNewContext(`${validation}\nvalidateLaunchConfig(config)`, { config: valid }),
    ).not.toThrow();
    expect(() => expandTemplateConfig(valid)).not.toThrow();
  }
});

async function expectRedactedTemplateAndRpc(
  parameters: Record<string, unknown>,
  expected: Record<string, unknown>,
  baseUrl = origin,
  token = web.sessionToken,
) {
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const { bundleFor } = await import('../../runtime/tests/fixtures/workflow.js');
  const config = {
    ...(parseTemplateYaml(renderTemplateYaml('compiler-opt')) as object),
    parameters,
  };
  const imported = await templateResponse('import', { yaml: stringify(config) }, baseUrl, token);
  expect(imported.status).toBe(200);
  const importedConfig = await imported.json();
  expect(importedConfig.parameters).toStrictEqual(expected);
  const exported = await templateResponse('export', config, baseUrl, token);
  expect(exported.status).toBe(200);
  expect(parseTemplateYaml((await exported.json()).yaml)).toStrictEqual(importedConfig);

  const call = async (method: string, params: Record<string, unknown>) => {
    const response = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ADF-Session-Token': token,
        Origin: baseUrl,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.error).toBeUndefined();
    return payload.result;
  };
  const runId = 'credential-assignment-regression';
  await call('run', {
    runId,
    bundle: bundleFor({ gate: { kind: 'gate', inputs: {}, outcomes: ['pass'] } }),
    parameters,
    entryArtifacts: {},
    idempotencyKey: runId,
  });
  const events = await call('events', { runId, afterEventSeq: 0 });
  expect(events.events[0].kind).toBe('RunInitialized');
  expect(events.events[0].baseline.parameters).toStrictEqual(expected);
}

it('redacts Bearer token assignment keys without leaking the assigned value through YAML or RPC', async () => {
  await expectRedactedTemplateAndRpc(
    {
      notes:
        'Bearer token: unit-example; bearer token=another-example; Bearer  token: spaced-example',
    },
    { notes: 'Bearer token=[redacted]; bearer token=[redacted]; Bearer  token=[redacted]' },
  );
});

it('redacts multiline empty assignments independently through YAML and RPC', async () => {
  await expectRedactedTemplateAndRpc(
    {
      notes: 'API_KEY=\nBearer token: unit-example\nSECRET=second-secret',
      consecutive: 'API_KEY= \t\r\nSECRET:\r\nAUTH_TOKEN=Bearer\r\nPASSWORD=third-secret',
    },
    {
      notes: 'API_KEY=[redacted]\nBearer token=[redacted]\nSECRET=[redacted]',
      consecutive:
        'API_KEY=[redacted]\r\nSECRET=[redacted]\r\nAUTH_TOKEN=[redacted]\r\nPASSWORD=[redacted]',
    },
  );
});

it('redacts unclosed quoted assignments without consuming the next credential line', async () => {
  await expectRedactedTemplateAndRpc(
    {
      doubleQuoted: 'API_KEY="unclosed\nSECRET="real-secret"',
      singleQuoted: "API_KEY='unclosed\r\nSECRET='real-secret'",
    },
    {
      doubleQuoted: 'API_KEY=[redacted]\nSECRET=[redacted]',
      singleQuoted: 'API_KEY=[redacted]\r\nSECRET=[redacted]',
    },
  );
});

it('redacts all spaces and fragments of unclosed quoted credential values through YAML and RPC', async () => {
  await expectRedactedTemplateAndRpc(
    {
      doubleQuoted: 'API_KEY="first half second half\nSECRET="two',
      singleQuoted: "API_KEY='first half second half\r\nSECRET=two",
    },
    {
      doubleQuoted: 'API_KEY=[redacted]\nSECRET=[redacted]',
      singleQuoted: 'API_KEY=[redacted]\r\nSECRET=[redacted]',
    },
  );
});

it('redacts escaped quotes and dangling escapes in credential assignments through YAML and RPC', async () => {
  await expectRedactedTemplateAndRpc(
    {
      doubleQuoted: 'API_KEY="first \\"quoted secret tail\nSECRET=two',
      singleQuoted: "API_KEY='first \\'quoted secret tail\r\nSECRET=two",
      danglingDouble: 'API_KEY="partial value\\\nSECRET=two',
      danglingSingle: "API_KEY='partial value\\\r\nSECRET=two",
      danglingAtEnd: 'API_KEY="partial value\\',
      closed: String.raw`API_KEY="ends with \\"; SECRET='ends with \\'; safe note`,
      escapedClosed: String.raw`API_KEY="has \\\" inside"; SECRET='has \\\' inside'; safe note`,
      empty: `API_KEY=""; SECRET=''; safe note`,
    },
    {
      doubleQuoted: 'API_KEY=[redacted]\nSECRET=[redacted]',
      singleQuoted: 'API_KEY=[redacted]\r\nSECRET=[redacted]',
      danglingDouble: 'API_KEY=[redacted]\nSECRET=[redacted]',
      danglingSingle: 'API_KEY=[redacted]\r\nSECRET=[redacted]',
      danglingAtEnd: 'API_KEY=[redacted]',
      closed: 'API_KEY=[redacted]; SECRET=[redacted]; safe note',
      escapedClosed: 'API_KEY=[redacted]; SECRET=[redacted]; safe note',
      empty: 'API_KEY=[redacted]; SECRET=[redacted]; safe note',
    },
  );
});

it('redacts the active Studio session URL and hyphenated session headers through YAML and RPC', async () => {
  const { webSessionUrl } = await import('../src/browser.js');
  await expectRedactedTemplateAndRpc(
    {
      notes: `Launch: ${webSessionUrl(web.port, web.sessionToken)}`,
      text: `Active session is ${web.sessionToken}; X-ADF-Session-Token: header-secret`,
      headers: {
        'X-ADF-Session-Token': web.sessionToken,
        'x-adf-session-token': 'other-header-secret',
        idempotencyKey: 'legitimate-key',
        testSet: 'legitimate-test-set',
      },
    },
    {
      notes: `Launch: ${origin}/#token=[redacted credential]`,
      text: 'Active session is [redacted credential]; X-ADF-Session-Token=[redacted]',
      headers: { idempotencyKey: 'legitimate-key', testSet: 'legitimate-test-set' },
    },
  );
});

it('consumes whole credential assignments and Bearer tokens containing a configured secret substring', async () => {
  const { writeFileSync } = await import('node:fs');
  const secret = 'opaque-fixture-substring';
  const policyPath = join(directory, 'substring-policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [],
      debugCredentials: { codex: { OPENAI_API_KEY: secret } },
    }),
    { mode: 0o600 },
  );
  const owner = await startWebServer({ dataDir: join(directory, 'substring-driver'), policyPath });
  try {
    const token = `prefix-${secret}-suffix`;
    await expectRedactedTemplateAndRpc(
      {
        notes: `auth_token: Bearer ${token}; Authorization: Bearer ${token}; refresh_token=${token}`,
      },
      {
        notes:
          'auth_token=[redacted]; Authorization: [redacted credential]; refresh_token=[redacted]',
      },
      `http://127.0.0.1:${owner.port}`,
      owner.sessionToken,
    );
  } finally {
    await owner.close();
  }
});

it('round-trips YAML above 1 MiB through the file picker and rejects templates beyond the shared byte limits', async () => {
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const { stringify } = await import('yaml');
  const { importTemplate } = await import('../src/web/launch.js');
  const defaults = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const evalSpec = defaults.evalSpec as Record<string, unknown>;
  const first = 'a'.repeat(600 * 1024);
  const second = 'b'.repeat(600 * 1024);
  const config = {
    ...defaults,
    input: { text: first },
    evalSpec: { ...evalSpec, testSet: { text: second } },
  };
  const exported = await templateResponse('export', config);
  expect(exported.status).toBe(200);
  const { yaml } = (await exported.json()) as { yaml: string };
  const fileSize = Buffer.byteLength(yaml, 'utf8');
  expect(fileSize).toBeGreaterThan(1024 * 1024);
  expect(fileSize).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(Buffer.byteLength(JSON.stringify({ yaml }), 'utf8')).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(parseTemplateYaml(yaml)).toStrictEqual(config);

  const oversized = {
    ...config,
    evalSpec: { ...config.evalSpec, referenceOutput: { text: 'é'.repeat(500 * 1024) } },
  };
  const oversizedYaml = stringify(oversized);
  const oversizedBytes = Buffer.byteLength(oversizedYaml, 'utf8');
  expect(oversizedBytes).toBeGreaterThan(2 * 1024 * 1024);
  expect(oversizedYaml.length).toBeLessThan(2 * 1024 * 1024);
  const oversizedExport = await templateResponse('export', oversized);
  expect(oversizedExport.status).toBe(400);
  expect((await oversizedExport.json()).error.message).toContain('Template YAML exceeds 2 MiB');
  const oversizedImport = await templateResponse('import', { yaml: oversizedYaml });
  expect(oversizedImport.status).toBe(400);
  expect((await oversizedImport.json()).error.message).toContain('Template YAML exceeds 2 MiB');

  const escapeHeavyYaml = '"'.repeat(2 * 1024 * 1024);
  expect(Buffer.byteLength(JSON.stringify({ yaml: escapeHeavyYaml }))).toBeGreaterThan(
    4 * 1024 * 1024,
  );
  expect(() => importTemplate({ yaml: escapeHeavyYaml }, value => value)).toThrow(
    'Template YAML import payload exceeds 4 MiB',
  );

  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  let imports = 0;
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    expect(path).toBe('/api/templates/import');
    imports++;
    const response = await templateResponse('import', body);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error.message);
    return result;
  }
  const script = await (await fetch(`${origin}/app.js`)).text();
  const actual = await runLaunchScenario(
    script,
    `
    async function pick(text, size) {
      element('importTemplate').files = [{ size, text: async () => text }];
      await element('importTemplate').onchange();
    }
    await pick(yaml, fileSize);
    const accepted = { disabled: element('start').disabled, error: element('launchResult').textContent,
      sameInput: collectLaunch().input.text === first, sameTestSet: collectLaunch().evalSpec.testSet.text === second };
    await pick(oversizedYaml, oversizedBytes);
    const oversized = { disabled: element('start').disabled, error: element('launchResult').textContent };
    await pick(escapeHeavyYaml, 2 * 1024 * 1024);
    const escaped = { disabled: element('start').disabled, error: element('launchResult').textContent };
    return JSON.stringify({ accepted, oversized, escaped });
  `,
    { api, yaml, fileSize, first, second, oversizedYaml, oversizedBytes, escapeHeavyYaml },
  );
  expect(JSON.parse(actual)).toStrictEqual({
    accepted: { disabled: false, error: '', sameInput: true, sameTestSet: true },
    oversized: { disabled: true, error: 'Template YAML exceeds 2 MiB' },
    escaped: { disabled: true, error: 'Template YAML import payload exceeds 4 MiB' },
  });
  expect(imports).toBe(1);
}, 30000);

it('allows clearing an imported optional routerThreshold before Start and YAML Export', async () => {
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  const importedYaml = stringify({
    ...(parseTemplateYaml(renderTemplateYaml('compiler-opt')) as object),
    routerThreshold: 10,
  });
  const posts: { path: string; body: unknown }[] = [];
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    if (path === '/api/templates/import') {
      const response = await templateResponse('import', body);
      return await response.json();
    }
    posts.push({ path, body });
    if (path === '/api/templates/run') return { runId: 'cleared-threshold-run' };
    const response = await templateResponse('export', body);
    return await response.json();
  }
  const script = await (await fetch(`${origin}/app.js`)).text();
  const actual = await runLaunchScenario(
    script,
    `
    function findLabel(node, prefix) {
      if (node.textContent?.startsWith(prefix)) return node;
      for (const child of node.children ?? []) {
        const hit = findLabel(child, prefix);
        if (hit) return hit;
      }
      return null;
    }
    element('importTemplate').files = [{ size: fileSize, text: async () => importedYaml }];
    await element('importTemplate').onchange();
    const threshold = findLabel(element('launchFields'), 'Future router threshold (optional)').children[0];
    const initial = threshold.value;
    const thresholdType = threshold.type;
    const thresholdMode = threshold.inputMode;
    threshold.value = '   ';
    await element('start').onclick();
    const whitespaceStartError = element('launchResult').textContent;
    await element('exportTemplate').onclick();
    const whitespaceExportError = element('launchResult').textContent;
    const blockedPosts = posts.length;
    threshold.value = '';
    await element('start').onclick();
    await element('exportTemplate').onclick();
    return JSON.stringify({
      initial,
      thresholdType,
      thresholdMode,
      whitespaceStartError,
      whitespaceExportError,
      blockedPosts,
      error: element('launchResult').textContent,
      collected: collectLaunch(),
    });
  `,
    { api, posts, importedYaml, fileSize: Buffer.byteLength(importedYaml) },
  );
  const parsed = JSON.parse(actual);
  expect(parsed.initial).toBe(10);
  expect(parsed.thresholdType).toBe('text');
  expect(parsed.thresholdMode).toBe('numeric');
  expect(parsed.whitespaceStartError).toBe('routerThreshold: expected a finite number');
  expect(parsed.whitespaceExportError).toBe('routerThreshold: expected a finite number');
  expect(parsed.blockedPosts).toBe(0);
  expect(parsed.error).toBe('');
  expect(parsed.collected.routerThreshold).toBeUndefined();
  expect(posts.map(post => post.path)).toStrictEqual([
    '/api/templates/run',
    '/api/templates/export',
  ]);
  expect(posts[0]?.body).not.toHaveProperty('config.routerThreshold');
  expect(posts[1]?.body).not.toHaveProperty('routerThreshold');
});

it('preserves untouched CRLF and newline text while honoring explicit LF edits across Start and YAML Export', async () => {
  const { stringify } = await import('yaml');
  const { parseTemplateYaml, renderTemplateYaml } = await import('../src/templates/index.js');
  const { runInNewContext } = await import('node:vm');
  const metadata = await (
    await fetch(`${origin}/api/templates`, {
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    })
  ).json();
  const crlfInput = 'line1\r\nline2\r\n';
  const lfInput = 'line1\nline2\n';
  const crlfRef = 'ref1\r\nref2\r\n';
  const crlfPrompt = 'prompt1\r\nprompt2';
  const multilineToolchain = 'clang 18.0\nTarget arm64';
  const compiler = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const generator = compiler.generator as Record<string, unknown>;
  const evalSpec = compiler.evalSpec as Record<string, unknown>;
  const importedYaml = stringify({
    ...compiler,
    input: { text: crlfInput },
    generator: { ...generator, prompt: crlfPrompt },
    evalSpec: {
      ...evalSpec,
      toolchainVersion: multilineToolchain,
      referenceOutput: { text: crlfRef },
    },
  });
  const posts: { path: string; body: unknown }[] = [];
  async function api(path: string, body?: unknown) {
    if (path === '/api/templates') return metadata;
    if (path === '/api/templates/import') {
      const response = await templateResponse('import', body);
      return await response.json();
    }
    posts.push({ path, body });
    if (path === '/api/templates/run') return { runId: 'crlf-run' };
    const response = await templateResponse('export', body);
    return await response.json();
  }
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function append('),
    script.indexOf('function saveFile('),
  );
  const handlers = script.slice(
    script.indexOf("element('template').onchange"),
    script.indexOf("element('refresh').onclick"),
  );
  const actual = await runInNewContext(
    `
    (async () => {
      const nodes = new Map();
      function fakeNode(tag = 'div', fragment = false) {
        return {
          tag,
          fragment,
          dataset: {},
          children: [],
          _value: '',
          textContent: '',
          disabled: false,
          files: [],
          listeners: {},
          get value() {
            return this._value;
          },
          set value(next) {
            const text = next === undefined || next === null ? '' : String(next);
            if (this.tag === 'textarea') {
              this._value = text.replace(/\\r\\n|\\r/g, '\\n');
            } else if (this.tag === 'input' && this.type !== 'numeric') {
              this._value = text.replace(/[\\r\\n]/g, '');
            } else {
              this._value = text;
            }
          },
          append(node) { this.children.push(node); },
          replaceChildren(...items) {
            this.children = items.flatMap(node => (node.fragment ? node.children : [node]));
          },
          addEventListener(type, handler) {
            (this.listeners[type] ??= []).push(handler);
          },
        };
      }
      const document = {
        createElement(tag) { return fakeNode(tag, false); },
        createDocumentFragment() { return fakeNode('fragment', true); },
      };
      function element(id) {
        if (!nodes.has(id)) nodes.set(id, fakeNode('div', false));
        return nodes.get(id);
      }
      function findLabel(node, prefix) {
        if (node.textContent?.startsWith(prefix)) return node;
        for (const child of node.children ?? []) {
          const hit = findLabel(child, prefix);
          if (hit) return hit;
        }
        return null;
      }
      const value = id => element(id).value;
      const crypto = { randomUUID: () => 'test-run-id' };
      let metadata;
      let collectLaunch = null;
      let launchRevision = 0;
      function selectRun() {}
      async function refresh() {}
      function saveFile() {}
      ${logic}
      ${handlers}
      disableLaunch();
      await initializeLaunch();
      element('importTemplate').files = [{ size: fileSize, text: async () => importedYaml }];
      await element('importTemplate').onchange();
      await element('start').onclick();
      await element('exportTemplate').onclick();
      const entryText = findLabel(element('launchFields'), 'Content / absolute allowlisted path').children[0];
      entryText.value = 'changed';
      for (const handler of entryText.listeners.input ?? []) handler();
      entryText.value = lfInput;
      for (const handler of entryText.listeners.input ?? []) handler();
      await element('start').onclick();
      await element('exportTemplate').onclick();
      return JSON.stringify({ error: element('launchResult').textContent });
    })()
  `,
    { api, importedYaml, lfInput, fileSize: Buffer.byteLength(importedYaml), TextEncoder },
  );
  expect(JSON.parse(actual)).toStrictEqual({ error: '' });
  expect(posts).toHaveLength(4);
  expect(posts[0]?.body).toMatchObject({
    config: {
      input: { text: crlfInput },
      generator: { prompt: crlfPrompt },
      evalSpec: { toolchainVersion: multilineToolchain, referenceOutput: { text: crlfRef } },
    },
  });
  expect(posts[1]?.body).toMatchObject({
    input: { text: crlfInput },
    generator: { prompt: crlfPrompt },
    evalSpec: { toolchainVersion: multilineToolchain, referenceOutput: { text: crlfRef } },
  });
  expect(posts[2]?.body).toMatchObject({ config: { input: { text: lfInput } } });
  expect(posts[3]?.body).toMatchObject({ input: { text: lfInput } });
});

it('preserves open Frame stack state and renders recovery evidence on needs_recovery executions', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  const logic = script.slice(
    script.indexOf('function append('),
    script.indexOf('async function mutate('),
  );
  const actual = runInNewContext(`
    (() => {
      const nodes = new Map();
      function fakeNode(tag = 'div', fragment = false) {
        return {
          tag,
          fragment,
          open: false,
          dataset: {},
          children: [],
          value: '',
          textContent: '',
          className: '',
          append(node) { this.children.push(node); },
          replaceChildren(...items) {
            this.children = items.flatMap(node => (node.fragment ? node.children : [node]));
          },
          addEventListener() {},
        };
      }
      const document = {
        createElement(tag) { return fakeNode(tag, false); },
        createDocumentFragment() { return fakeNode('fragment', true); },
      };
      function element(id) {
        if (!nodes.has(id)) nodes.set(id, fakeNode('div', false));
        return nodes.get(id);
      }
      function collectText(node) {
        return [node.textContent, ...node.children.map(collectText)].filter(Boolean).join('\\n');
      }
      function runLabel(run) { return run.runId + ' · ' + run.status; }
      const state = {
        run: { runId: 'recovery-run', status: 'paused' },
        trajectory: { loops: [], attempts: [] },
        frames: { f1: { frameInstanceId: 'f1', status: 'paused', iteration: 1 } },
        waitingReasons: [],
        factsSummary: { activations: {} },
        executionsSummary: [
          {
            attemptId: 'attempt-1',
            executionKind: 'codex',
            phase: 'needs_recovery',
            externalEffectState: 'ambiguous_side_effect',
            recoveryNote: 'Supervised child exited before receipt flush',
          },
        ],
      };
      ${logic}
      renderTrajectory();
      const firstFrames = element('trajectory').children.find(node => node.dataset.section === 'frames');
      firstFrames.open = true;
      renderTrajectory();
      const refreshedFrames = element('trajectory').children.find(node => node.dataset.section === 'frames');
      return JSON.stringify({
        preservedOpen: refreshedFrames.open,
        text: collectText(element('trajectory')),
      });
    })()
  `);
  const parsed = JSON.parse(actual);
  expect(parsed.preservedOpen).toBe(true);
  expect(parsed.text).toContain('ambiguous_side_effect');
  expect(parsed.text).toContain('Supervised child exited before receipt flush');
  expect(parsed.text).toContain('Recheck recovery: attempt-1');
});
