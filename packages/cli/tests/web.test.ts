import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { computeGraphDigest, type KernelEvent, type LoopNode } from '@adf/kernel';
import type { EventsResult, InspectRunResult, MutationResult } from '@adf/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bundle, edge, graph } from '../../../fixtures/templates/kernel.js';
import { bundleFor, router } from '../../runtime/tests/fixtures/workflow.js';
import { startWebServer } from '../src/legacy-entry.js';
import {
  expandTemplateConfig,
  parseTemplateYaml,
  renderTemplateYaml,
} from '../src/templates/index.js';
import { digest, policyFile, publicDriver } from './fixtures/public-driver.js';

let directory: string;
let web: Awaited<ReturnType<typeof startWebServer>>;
let origin: string;
let sequence = 0;
let author: Awaited<ReturnType<typeof publicDriver>> | undefined;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-web-'));
  web = await startWebServer({ dataDir: directory });
  origin = `http://127.0.0.1:${web.port}`;
});
afterEach(async () => {
  await author?.close();
  author = undefined;
  await web.close();
  rmSync(directory, { recursive: true, force: true });
});

function rpc(
  method: string,
  params: Record<string, unknown> = {},
  options: { token?: string; origin?: string; url?: string } = { token: web.sessionToken, origin },
) {
  return fetch(`${options.url ?? origin}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token === undefined ? {} : { 'X-ADF-Session-Token': options.token }),
      ...(options.origin === undefined ? {} : { Origin: options.origin }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
  });
}

async function authorConnection() {
  author ??= await publicDriver(directory);
  return author;
}

function blobUrl(digest: string, preview = false, server = web) {
  return `http://127.0.0.1:${server.port}/api/blobs/${digest}${preview ? '/preview' : ''}`;
}

function fetchBlob(digest: string, preview = false, server = web) {
  return fetch(blobUrl(digest, preview, server), {
    headers: { 'X-ADF-Session-Token': server.sessionToken },
  });
}

async function result<Result>(method: string, params: Record<string, unknown>) {
  const response = await rpc(method, params);
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { result: Result; error?: unknown };
  expect(payload.error).toBeUndefined();
  return payload.result;
}

function requestStatus(path: string, headers: string[]) {
  return new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(origin + path, { headers }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.end();
  });
}

it('binds only loopback and requires exact, single Host, Origin and session token headers', async () => {
  expect(web.server.address()).toMatchObject({ address: '127.0.0.1' });
  const host = new URL(origin).host;
  const driver = await authorConnection();
  const stored = await driver.put('safe text');
  const path = `/api/blobs/${stored}/preview`;
  const valid = ['Host', host, 'X-ADF-Session-Token', web.sessionToken];
  expect(await requestStatus(path, valid)).toBe(200);
  for (const headers of [
    ['Host', 'foreign.example', ...valid.slice(2)],
    [...valid, 'Host', host],
    [...valid, 'X-ADF-Session-Token', web.sessionToken],
    [...valid, 'Origin', origin, 'Origin', origin],
    [...valid, 'Origin', `${origin}/`],
  ]) {
    expect(await requestStatus(path, headers)).toBe(403);
  }
  for (const method of ['inspect', 'cancel', 'preview', 'compare']) {
    expect((await rpc(method, {}, {})).status).toBe(403);
    expect((await rpc(method, {}, { token: '0'.repeat(64), origin })).status).toBe(403);
    expect(
      (await rpc(method, {}, { token: web.sessionToken, origin: 'https://foreign.example' }))
        .status,
    ).toBe(403);
  }
  for (const method of [
    'decide_gate',
    'submit',
    'retry_step',
    'abort_iteration',
    'cancel',
    'recheck_recovery',
  ]) {
    expect((await rpc(method, {}, { token: web.sessionToken })).status).toBe(403);
    expect(
      (await rpc(method, {}, { token: web.sessionToken, origin: `http://localhost:${web.port}` }))
        .status,
    ).toBe(403);
  }
  expect((await rpc('inspect', {}, { token: web.sessionToken })).status).toBe(200);
  for (const preview of [false, true]) {
    const url = blobUrl(stored, preview);
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(url, { headers: { 'X-ADF-Session-Token': 'wrong' } })).status).toBe(403);
    expect(
      (
        await fetch(url, {
          headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: 'https://foreign.example' },
        })
      ).status,
    ).toBe(403);
  }
  const download = await fetchBlob(stored);
  expect(download.status).toBe(200);
  expect(download.headers.get('x-content-type-options')).toBe('nosniff');
  expect(download.headers.get('content-disposition')).toBe(`attachment; filename="${stored}.blob"`);
  expect(download.headers.get('content-type')).toBe('application/octet-stream');
  expect(await download.text()).toBe('safe text');
});

it('returns 404 for removed routes and refuses authoring and direct blob RPC', async () => {
  for (const [method, path] of [
    ['GET', '/api/templates'],
    ['POST', '/api/templates/import'],
    ['POST', '/api/templates/export'],
    ['POST', '/api/templates/run'],
    ['POST', '/api/runs/launch'],
    ['GET', '/api/runs/source/editable?checkpointId=frozen'],
    ['POST', '/api/runs/source/proposal-preview'],
    ['POST', '/api/runs/source/proposal-compare'],
    ['POST', '/api/runs/source/proposal-fork'],
  ] as const) {
    const response = await fetch(origin + path, {
      method,
      headers: { 'X-ADF-Session-Token': web.sessionToken, Origin: origin },
    });
    expect(response.status, path).toBe(404);
  }
  for (const [method, params] of [
    ['run', {}],
    ['fork', { runMode: 'debug' }],
    ['blob.put', { contentBase64: 'YQ==' }],
    ['blob.put', { sourcePath: '/tmp/secret' }],
    ['blob.get', { digest: '0'.repeat(64) }],
  ] as const) {
    expect((await rpc(method, params)).status).toBe(403);
  }
  expect(await result('inspect', {})).toStrictEqual({ runs: [] });
});

async function blobPreview(bytes: Buffer) {
  const driver = await authorConnection();
  const { digest } = await driver.call<{ digest: string }>('blob.put', {
    contentBase64: bytes.toString('base64'),
  });
  const response = await fetchBlob(digest, true);
  expect(response.status).toBe(200);
  return response.json();
}

it('bounds redacted log previews by lines and drops a partial credential at the byte boundary', async () => {
  const text = `OPENAI_API_KEY=secret-value\n${directory}/private.txt\n${'line\n'.repeat(10000)}`;
  expect(await blobPreview(Buffer.from(text))).toStrictEqual({
    text: ['OPENAI_API_KEY=[redacted]', '[dataDir]/private.txt', ...Array(198).fill('line')].join(
      '\n',
    ),
    truncated: true,
    binary: false,
  });
  const partial = `safe\n${'x'.repeat(16 * 1024 - 7)}TOKEN=opaque-partial-secret`;
  expect(await blobPreview(Buffer.from(partial))).toStrictEqual({
    text: 'safe',
    truncated: true,
    binary: false,
  });
});

it('rejects oversized authenticated RPC bodies', async () => {
  const response = await rpc('inspect', { oversized: 'x'.repeat(4 * 1024 * 1024) });
  expect(response.status).toBe(400);
  expect(await response.text()).toBe('Request failed');
});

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

it('serves the Inspector panels with CSP and safe DOM rendering and delegates read commands', async () => {
  const page = await fetch(origin);
  const html = await page.text();
  expect(html).toContain('Run overview');
  expect(html).toContain('Envelope preview / Diff');
  expect(html).toContain('Checkpoints and fork lineage');
  expect(html).toContain('Operational controls');
  expect(html).toContain('type="module" src="/app.js"');
  expect(html).not.toMatch(/(?:src|href)=["']https?:/);
  expect(page.headers.get('content-security-policy')).toBe(
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  expect(page.headers.get('cache-control')).toBe('no-store');
  expect(page.headers.get('referrer-policy')).toBe('no-referrer');
  const script = await (await fetch(`${origin}/app.js`)).text();
  expect(script).toContain("history.replaceState(null, '', location.pathname)");
  expect(script).toContain('sessionStorage');
  expect(script).toContain('textContent');
  expect(html + script).not.toContain('innerHTML');
  expect(script).not.toMatch(/fetch\(["']https?:/);
  const css = await (await fetch(`${origin}/style.css`)).text();
  expect(css).not.toMatch(/@import|url\(https?:/);
  execFileSync(process.execPath, [
    '--check',
    new URL('../src/web/static/app.js', import.meta.url).pathname,
  ]);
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

it('clears confirmation when a preview starts or its target or mode changes', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = await (await fetch(`${origin}/app.js`)).text();
  class ElementFixture {
    children: ElementFixture[] = [];
    textContent = '';
    value = '';
    disabled = false;
    onclick?: () => unknown;
    onchange?: () => void;
    oninput?: () => void;

    append(child: ElementFixture) {
      this.children.push(child);
    }
    replaceChildren() {
      this.children = [];
    }
    addEventListener(_event: string, listener: () => unknown) {
      this.onclick = listener;
    }
  }
  const elements = new Map<string, ElementFixture>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new ElementFixture());
    return elements.get(id)!;
  }
  const compiled = {
    status: 'compiled',
    envelopeDigest: 'digest-a',
    envelope: { plugin: { id: 'codex' }, inputs: [] },
  };
  const fetchRpc = vi.fn(async (_path: string, options: { body: string }) => {
    const { method, params } = JSON.parse(options.body);
    if (method === 'preview' && params.targetActivationId === 'A') {
      return Response.json({ result: compiled });
    }
    return Response.json({ error: { message: 'Preview B failed', data: { code: 'not_found' } } });
  });
  runInNewContext(
    `${script.slice(0, script.lastIndexOf('\nguarded(refresh);'))}
    currentRun = 'source';
    state = {
      run: { status: 'running' },
      waitingReasons: [{ code: 'awaiting_submit', activationId: 'A' }],
    };`,
    {
      location: { hash: '', pathname: '/' },
      sessionStorage: { getItem: () => '' },
      history: { replaceState() {} },
      URLSearchParams,
      crypto: { randomUUID: () => 'test-id' },
      document: { getElementById: element, createElement: () => new ElementFixture() },
      fetch: fetchRpc,
    },
  );
  const preview = element('preview').onclick!;
  const submit = () =>
    element('envelope').children.find(child => child.textContent === 'Submit confirmed envelope');
  element('mode').value = 'activation';
  element('target').value = 'A';
  await preview();
  expect(submit()?.onclick).toBeTypeOf('function');
  expect(element('reference').disabled).toBe(false);

  const repeat = preview();
  expect(submit()).toBeUndefined();
  expect(element('reference').disabled).toBe(true);
  await repeat;
  const staleSubmit = submit()!.onclick!;

  element('target').value = 'B';
  element('target').oninput!();
  expect(submit()).toBeUndefined();
  await preview();
  expect(element('status').textContent).toContain('Preview B failed');
  expect(submit()).toBeUndefined();
  expect(element('reference').disabled).toBe(true);
  await staleSubmit();
  expect(fetchRpc.mock.calls.map(([, { body }]) => JSON.parse(body))).toStrictEqual(
    ['A', 'A', 'B'].map(targetActivationId => ({
      jsonrpc: '2.0',
      id: 'test-id',
      method: 'preview',
      params: { mode: 'activation', runId: 'source', targetActivationId },
    })),
  );

  element('target').value = 'A';
  await preview();
  expect(submit()).toBeDefined();
  element('mode').value = 'recorded';
  element('mode').onchange!();
  expect(submit()).toBeUndefined();
  expect(element('reference').disabled).toBe(true);
  element('mode').value = 'activation';
  const pending = preview();
  element('mode').value = 'recorded';
  element('mode').onchange!();
  await pending;
  expect(submit()).toBeUndefined();
  expect(element('reference').disabled).toBe(true);
});

it('inspects stdio-created forks, previews envelopes, gate decisions and stale operations through HTTP', async () => {
  const draftBundle = bundleFor({
    route: router(undefined, 'auto'),
    gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] },
    next: router(),
  });
  const driver = await authorConnection();
  await driver.call('run', {
    runId: 'source',
    runMode: 'debug',
    idempotencyKey: 'source',
    bundle: draftBundle,
    parameters: { route: { score: 12 } },
    entryArtifacts: {},
  });
  const state = await result<InspectRunResult>('inspect', { runId: 'source' });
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
  for (const slot of [['call'], { toString: 0 }]) {
    const invalidPath = await rpc('preview', {
      mode: 'draft',
      sourceRunId: 'source',
      checkpointId: checkpoint.checkpointId,
      draftBundle,
      targetGraphPath: [{ nodeId: 'next', slot }],
    });
    expect(await invalidPath.json()).toMatchObject({ error: { code: -32602 } });
  }
  await driver.call('fork', {
    newRunId: 'fork',
    sourceRunId: 'source',
    checkpointId: checkpoint.checkpointId,
    draftBundle,
    idempotencyKey: 'fork',
    runMode: 'debug',
  });
  const fork = await result<InspectRunResult>('inspect', { runId: 'fork' });
  expect(fork.run.runMode).toBe('debug');
  expect(fork.trajectory.forkOrigin).toMatchObject({
    sourceRunId: 'source',
    sourceCheckpointId: checkpoint.checkpointId,
    sourceEventSeq: checkpoint.sourceEventSeq,
  });
  const gate = fork.openGates[0]!;
  const decision = {
    runId: 'fork',
    actorId: 'web',
    idempotencyKey: 'gate',
    decisionId: 'decision',
    gateInstanceId: gate.gateInstanceId,
    bindingDigest: gate.bindingDigest,
    outcome: 'pass',
    reason: 'Reviewed the frozen evidence',
  };
  const first = await result('decide_gate', decision);
  expect(await result('decide_gate', decision)).toStrictEqual(first);
  expect(
    await (
      await rpc('decide_gate', { ...decision, idempotencyKey: 'stale', decisionId: 'stale' })
    ).json(),
  ).toMatchObject({ error: { data: { code: 'stale_conflict', kernelCode: 'stale_gate' } } });
  const after = await result<InspectRunResult>('inspect', { runId: 'fork' });
  const activation = after.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
  if (!('activationId' in activation)) {
    throw new Error('Missing activation');
  }
  const preview = await result<{ envelopeDigest: string }>('preview', {
    mode: 'activation',
    runId: 'fork',
    targetActivationId: activation.activationId,
  });
  const submission = {
    runId: 'fork',
    actorId: 'web',
    idempotencyKey: 'submit',
    targetActivationId: activation.activationId,
    expectedEnvelopeDigest: preview.envelopeDigest,
  };
  expect(
    await (
      await rpc('submit', {
        ...submission,
        idempotencyKey: 'stale-submit',
        expectedEnvelopeDigest: '0'.repeat(64),
      })
    ).json(),
  ).toMatchObject({ error: { data: { code: 'stale_conflict' } } });
  await result('submit', submission);
  const page = await result<{ events: { eventSeq: number }[]; nextCursor: number }>('events', {
    runId: 'fork',
    afterEventSeq: fork.headEventSeq,
  });
  expect(page.events.length).toBeGreaterThan(0);
  expect(page.events.every(event => event.eventSeq > fork.headEventSeq)).toBe(true);
  const comparison = await result<{ comparable: boolean; reasons: string[] }>('compare', {
    experimentSpecDigest: '0'.repeat(64),
    baselineRunId: 'source',
    proposedRunId: 'fork',
  });
  expect(comparison).toMatchObject({ comparable: false, reasons: ['invalid_experiment_spec'] });
  const rejection = await driver.call<MutationResult>('run', {
    runId: 'rejected',
    runMode: 'debug',
    idempotencyKey: 'rejected',
    bundle: bundleFor({ gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] } }),
    parameters: {},
    entryArtifacts: {},
  });
  const rejectedGate = (await result<InspectRunResult>('inspect', { runId: rejection.runId }))
    .openGates[0]!;
  await result('decide_gate', {
    ...decision,
    runId: rejection.runId,
    gateInstanceId: rejectedGate.gateInstanceId,
    bindingDigest: rejectedGate.bindingDigest,
    outcome: 'reject',
  });
  expect(
    (await driver.events(rejection.runId)).find(event => event.kind === 'DecisionAccepted'),
  ).toMatchObject({ decision: { outcome: 'reject' } });
  await result('cancel', { runId: 'source', actorId: 'web', idempotencyKey: 'cancel' });
  expect((await result<InspectRunResult>('inspect', { runId: 'source' })).run.status).toBe(
    'cancelled',
  );
});

it('catches up to the event head across pages without gaps or duplicates', async () => {
  const driver = await authorConnection();
  const runId = 'paged';
  await driver.call('run', {
    runId,
    runMode: 'debug',
    bundle: bundleFor({ first: router(undefined, 'auto'), second: router(undefined, 'auto') }),
    parameters: { route: { score: 12 } },
    entryArtifacts: {},
    idempotencyKey: runId,
  });
  const snapshot = await driver.events(runId);
  expect(snapshot.length).toBeGreaterThan(2);
  const events = [];
  let cursor = 0;
  for (let count = 0; count <= snapshot.length; count++) {
    const page = await result<EventsResult>('events', { runId, afterEventSeq: cursor, limit: 2 });
    expect(page.events.length).toBeLessThanOrEqual(2);
    expect(page.nextCursor).toBeGreaterThan(cursor);
    expect(page.headEventSeq).toBe(snapshot.at(-1)?.eventSeq);
    expect(page.hasMore).toBe(page.nextCursor < page.headEventSeq);
    events.push(...page.events.map(event => event.eventSeq));
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  }
  expect(events).toStrictEqual(snapshot.map(event => event.eventSeq));
  expect(await result('events', { runId, afterEventSeq: cursor, limit: 2 })).toStrictEqual({
    events: [],
    nextCursor: cursor,
    headEventSeq: cursor,
    hasMore: false,
  });
});

it('retries failed attempts and forwards recovery rechecks with stale guards', async () => {
  const driver = await authorConnection();
  const runId = 'retry';
  await driver.call('run', {
    runId,
    runMode: 'debug',
    bundle: bundleFor({
      route: router(
        { ...router().config, source: { kind: 'parameter', path: ['missing'] } },
        'auto',
      ),
    }),
    parameters: {},
    entryArtifacts: {},
    idempotencyKey: runId,
  });
  const failed = await result<InspectRunResult>('inspect', { runId });
  const failedAttemptId = failed.trajectory.attempts[0]!.attemptId;
  const targetActivationId = failed.waitingReasons[0]!.activationId;
  const retried = await result<MutationResult>('retry_step', {
    runId,
    targetActivationId,
    failedAttemptId,
    actorId: 'web',
    idempotencyKey: 'retry',
  });
  expect(retried.accepted).toBe(true);
  const after = await result<InspectRunResult>('inspect', { runId });
  expect(after.trajectory.attempts).toHaveLength(2);
  const response = await rpc('recheck_recovery', {
    runId,
    attemptId: failedAttemptId,
    actorId: 'web',
    idempotencyKey: 'recheck',
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    error: { data: { code: 'stale_conflict' }, message: 'Attempt is not awaiting recovery' },
  });
});

it('aborts only the expected active iteration and records the operator interruption', async () => {
  const driver = await authorConnection();
  const body = graph(
    'body',
    { gate: { kind: 'gate', inputs: {}, outcomes: ['pass'] } },
    [edge('gate', 'pass', 'again', true)],
    { again: { outputs: {} } },
  );
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: {},
    carry: {},
    budget: { maxIterations: 2 },
    continueOutcomes: ['again'],
    stopOutcomes: [],
    selection: { kind: 'last_or_early_exit', outputMaps: { budget_exhausted: {} } },
  };
  const runId = 'abort';
  await driver.call('run', {
    runId,
    runMode: 'debug',
    bundle: bundle(
      graph('root', { loop }, [
        edge('loop', 'budget_exhausted', 'done', true),
        edge('loop', 'aborted_exhausted', 'done', true),
      ]),
      body,
    ),
    parameters: {},
    entryArtifacts: {},
    idempotencyKey: runId,
  });
  const first = await result<InspectRunResult>('inspect', { runId });
  const frame = first.trajectory.loops[0]!.iterations[0]!.frameInstanceId;
  const abort = { runId, expectedIterationFrameId: frame, actorId: 'web', idempotencyKey: 'abort' };
  expect(await result('abort_iteration', abort)).toMatchObject({ accepted: true });
  const after = await result<InspectRunResult>('inspect', { runId });
  expect(after.trajectory.loops[0]!.iterations).toMatchObject([
    { status: 'aborted', endReason: 'aborted_by_control' },
    { status: 'running' },
  ]);
  expect(
    await (await rpc('abort_iteration', { ...abort, idempotencyKey: 'stale' })).json(),
  ).toMatchObject({ error: { data: { code: 'stale_conflict', kernelCode: 'stale_iteration' } } });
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
      const selectionRevision = 0;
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
          waitingReasons: [],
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
      function renderExperiment() {}
      function table() {}
      function append() {}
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
    summary: {
      headEventSeq: 12,
      waiting: [],
      rounds: ['search: 2/4'],
      incumbent: ['search: round 2 / 13'],
    },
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
            waitingReasons: [],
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
      async function events() {
        const next = snapshots[currentRun];
        if (runSummaries.get(currentRun)?.headEventSeq !== next.headEventSeq) {
          cacheRunSummary(await rpc('inspect', { runId: currentRun }));
        }
      }
      function renderTrajectory() {}
      function renderControls() {}
      function renderCheckpoints() {}
      function renderExperiment() {}
      let cursor;
      let inspectedHead;
      let lastInspectAt;
      let state;
      let reference;
      let lastEnvelope;
      let selectionRevision = 0;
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

async function expectRedactedEvents(
  parameters: Record<string, unknown>,
  expected: Record<string, unknown>,
  server = web,
  dataDir = directory,
) {
  const driver = server === web ? await authorConnection() : await publicDriver(dataDir);
  try {
    const runId = 'credential-assignment-regression';
    await driver.call('run', {
      runId,
      runMode: 'debug',
      bundle: bundleFor({ gate: { kind: 'gate', inputs: {}, outcomes: ['pass'] } }),
      parameters,
      entryArtifacts: {},
      idempotencyKey: runId,
    });
    const response = await rpc(
      'events',
      { runId, afterEventSeq: 0, limit: 1 },
      {
        url: `http://127.0.0.1:${server.port}`,
        token: server.sessionToken,
      },
    );
    expect(response.status).toBe(200);
    const page = (await response.json()).result as { events: KernelEvent[] };
    const event = page.events[0];
    expect(event?.kind).toBe('RunInitialized');
    if (event?.kind !== 'RunInitialized') throw new Error('Missing initial event');
    expect(event.baseline.parameters).toStrictEqual(expected);
  } finally {
    if (server !== web) await driver.close();
  }
}

it('redacts trusted executables and host roots in URI and flag paths through HTTP', async () => {
  const codex = '/opt/acme/review/bin/codex';
  const codexBinary = join(directory, 'codex-binary');
  const codexAlias = join(directory, 'codex-alias');
  const realExecutable = join(directory, 'agy-binary');
  const agy = join(directory, 'agy-alias');
  writeFileSync(codexBinary, '', { mode: 0o700 });
  symlinkSync(codexBinary, codexAlias);
  writeFileSync(realExecutable, '', { mode: 0o700 });
  symlinkSync(realExecutable, agy);
  const dataDir = join(directory, 'path-driver');
  const server = await startWebServer({
    dataDir,
    trustedCodexExecutables: [codex, codexAlias],
    trustedAgyExecutables: [agy],
  });
  const home = homedir();
  const unrelated = `keep ${codex}-helper and prefix-I${home}/project/headers`;
  try {
    await expectRedactedEvents(
      {
        codex: [
          `started ${codex} successfully`,
          codexAlias,
          realpathSync(codexAlias),
          `file://${codex}?debug=1`,
          `spawn (${codex})`,
        ],
        agy: [agy, realpathSync(agy)],
        paths: [
          `-I${home}/project/headers`,
          `-I${home} -L${home}/lib`,
          `-L${home}/project/lib`,
          `-isystem${home}/sdk/include`,
          `-iquote${home}/project/include`,
          `file://${home}/work/input`,
          `include=${home}/project/headers`,
          `path:${home}/project/lib`,
        ],
        unrelated,
      },
      {
        codex: [
          'started [codex-executable:0] successfully',
          '[codex-executable:1]',
          '[codex-executable:1]',
          'file://[codex-executable:0]?debug=1',
          'spawn ([codex-executable:0])',
        ],
        agy: ['[agy-executable:0]', '[agy-executable:0]'],
        paths: [
          '-I[home]/project/headers',
          '-I[home] -L[home]/lib',
          '-L[home]/project/lib',
          '-isystem[home]/sdk/include',
          '-iquote[home]/project/include',
          'file://[home]/work/input',
          'include=[home]/project/headers',
          'path:[home]/project/lib',
        ],
        unrelated,
      },
      server,
      dataDir,
    );
  } finally {
    await server.close();
  }
});

it('recursively removes credential keys without dropping ordinary workflow fields', async () => {
  const keys = [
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
  const credentials = Object.fromEntries(keys.map((key, index) => [key, `private-value-${index}`]));
  const inline = keys
    .map((key, index) => `${key}="private-inline-${index} more-private"`)
    .join('; ');
  const workflowFields = { idempotencyKey: 'legitimate-key', testSet: 'legitimate-test-set' };
  await expectRedactedEvents(
    { ...credentials, ...workflowFields, nested: [{ ...credentials, inline }] },
    { ...workflowFields, nested: [{ inline: keys.map(key => `${key}=[redacted]`).join('; ') }] },
  );
});

it('redacts the complete Bearer value after a credential assignment', async () => {
  await expectRedactedEvents(
    {
      notes:
        'auth_token: Bearer secret-xyz; refresh_token="Bearer other-opaque-value"; bearer_token=Bearer third-value',
    },
    { notes: 'auth_token=[redacted]; refresh_token=[redacted]; bearer_token=[redacted]' },
  );
});

it('scrubs configured and resolved Codex and AGY credential homes in diagnostics', async () => {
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
  const dataDir = join(directory, 'credential-driver');
  const server = await startWebServer({ dataDir, policyPath });
  const driver = await publicDriver(dataDir);
  try {
    const paths = [codexHome, realpathSync(codexHome), agyHome, realpathSync(agyHome)];
    const notes = paths.map(path => `home ${path}`).join('; ');
    const expected = paths.map(() => 'home [redacted credential]').join('; ');
    const stored = await driver.put(notes);
    const preview = await fetchBlob(stored, true, server);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toStrictEqual({ text: expected, binary: false, truncated: false });
    expect(await (await fetchBlob(stored, false, server)).text()).toBe(notes);
  } finally {
    await driver.close();
    await server.close();
  }
});

it('[os-agent] uses one policy snapshot for execution and redaction and identifies an attached owner', async () => {
  const dataDir = join(directory, 'snapshot-driver');
  const policyPath = join(directory, 'snapshot-policy.json');
  const credential = 'opaque-fixture-credential';
  const replacement = 'different-fixture-credential';
  const customHome = 'opaque-service-home-credential';
  const executable = join(directory, 'fixture-codex');
  writeFileSync(
    executable,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi',
      'while [ "$1" != "-o" ]; do shift; done',
      'printf "%s" "$OPENAI_API_KEY" > "$2"',
    ].join('\n'),
    { mode: 0o700 },
  );
  const defaults = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
  const verifier = 'raise SystemExit(1)';
  const template = expandTemplateConfig({
    ...defaults,
    input: { text: '10' },
    generator: { runner: 'codex', executable, prompt: 'baseline', permissions: 'read-only' },
    evalSpec: { ...(defaults.evalSpec as object), verifier: { text: verifier } },
  });
  policyFile(policyPath, [template.bundle], verifier);
  const original = {
    ...JSON.parse(readFileSync(policyPath, 'utf8')),
    debugCredentials: {
      codex: { OPENAI_API_KEY: credential, ADF_DEBUG_SERVICE_HOME: customHome },
    },
  };
  writeFileSync(policyPath, JSON.stringify(original));
  // The owner and HTTP responder must both use the policy captured before Driver startup.
  const starting = startWebServer({ dataDir, policyPath, trustedCodexExecutables: [executable] });
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [],
      debugCredentials: { codex: { OPENAI_API_KEY: replacement } },
    }),
  );
  const server = await starting;
  const driver = await publicDriver(dataDir);
  const options = {
    url: `http://127.0.0.1:${server.port}`,
    token: server.sessionToken,
    origin: `http://127.0.0.1:${server.port}`,
  };
  try {
    for (const blob of template.blobs) {
      const stored = await driver.call<{ digest: string }>('blob.put', {
        contentBase64: Buffer.from(blob.bytes).toString('base64'),
      });
      expect(stored.digest).toBe(blob.digest);
    }
    const runId = 'snapshot';
    await driver.call('run', {
      runId,
      idempotencyKey: runId,
      bundle: template.bundle,
      parameters: template.parameters,
      entryArtifacts: template.entryArtifacts,
      runMode: template.runMode,
    });
    const ready = await driver.activationPreview(runId);
    expect(
      await (
        await rpc(
          'submit',
          {
            runId,
            actorId: 'web',
            idempotencyKey: 'snapshot-submit',
            targetActivationId: ready.activationId,
            expectedEnvelopeDigest: ready.preview.envelopeDigest,
          },
          options,
        )
      ).json(),
    ).toMatchObject({ result: { accepted: true } });
    let generated = false;
    for (let count = 0; count < 100; count++) {
      const inspected = await driver.inspect(runId);
      generated = inspected.trajectory.attempts.some(
        attempt => attempt.nodeId === 'generate' && attempt.status === 'succeeded',
      );
      if (generated) break;
      await setTimeout(30);
    }
    expect(generated).toBe(true);
    const produced = await fetchBlob(digest(credential), true, server);
    expect(produced.status).toBe(200);
    expect(await produced.json()).toMatchObject({ text: '[redacted credential]' });
    const stored = await driver.put(`${credential}\n${customHome}\n${replacement}`);
    const response = await fetchBlob(stored, true, server);
    expect(response.headers.get('X-ADF-Policy-Synced')).toBe('true');
    expect(await response.json()).toMatchObject({
      text: `[redacted credential]\n[redacted credential]\n${replacement}`,
    });

    const attached = await startWebServer({ dataDir });
    try {
      const bare = [
        'AIzaabcdefghijklmnopqrstuv',
        'ya29.fixture-token',
        'ghp_abcdefghijklmnopqrstuv',
        'glpat-abcdefghijklmnop',
        'xoxb-12345-fixture-token',
        'sk-abcdefghijklmnop',
      ];
      const response = await fetchBlob(await driver.put(bare.join('\n')), true, attached);
      expect(response.headers.get('X-ADF-Policy-Synced')).toBe('false');
      expect(await response.json()).toMatchObject({
        text: bare.map(() => '[redacted credential]').join('\n'),
      });
    } finally {
      await attached.close();
    }
  } finally {
    await driver.close();
    await server.close();
  }
}, 30000);

it('redacts Bearer token assignment keys without leaking the assigned value through RPC', async () => {
  await expectRedactedEvents(
    {
      notes:
        'Bearer token: unit-example; bearer token=another-example; Bearer  token: spaced-example',
    },
    { notes: 'Bearer token=[redacted]; bearer token=[redacted]; Bearer  token=[redacted]' },
  );
});

it('redacts multiline empty assignments independently through RPC', async () => {
  await expectRedactedEvents(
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
  await expectRedactedEvents(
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

it('redacts all spaces and fragments of unclosed quoted credential values through RPC', async () => {
  await expectRedactedEvents(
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

it('redacts escaped quotes and dangling escapes in credential assignments through RPC', async () => {
  await expectRedactedEvents(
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

it('redacts the active Inspector session URL and hyphenated session headers through RPC', async () => {
  const { webSessionUrl } = await import('../src/browser.js');
  await expectRedactedEvents(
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
    await expectRedactedEvents(
      {
        notes: `auth_token: Bearer ${token}; Authorization: Bearer ${token}; refresh_token=${token}`,
      },
      {
        notes:
          'auth_token=[redacted]; Authorization: [redacted credential]; refresh_token=[redacted]',
      },
      owner,
      join(directory, 'substring-driver'),
    );
  } finally {
    await owner.close();
  }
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
