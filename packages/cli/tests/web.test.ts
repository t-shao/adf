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
    runMode: 'production',
    idempotencyKey: 'source',
    bundle: draftBundle,
    parameters: { route: { score: 12 } },
    entryArtifacts: {},
  });
  type Inspect = import('@adf/protocol').InspectRunResult;
  const state = await result<Inspect>('inspect', { runId: 'source' });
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
