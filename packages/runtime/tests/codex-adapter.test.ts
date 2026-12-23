import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { expect, it } from 'vitest';
import { Compiler } from '../src/compiler.js';
import { inspectIsolationCapabilities } from '../src/execution/isolation.js';
import { codexFailure } from '../src/plugins/codex-session.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { loadHostPolicy } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { ReceiptStore } from '../src/storage/receipt-store.js';
import { createLocalWorker } from '../src/worker/local-backend.js';

it('distinguishes a host timeout from a terminal Codex error without returning provider text', () => {
  const failed = (message: string) => JSON.stringify({ type: 'turn.failed', error: { message } });
  const result = {
    exitCode: 1,
    signal: null,
    timedOut: false,
    durationMs: 17,
    stdoutPreview: failed('workspace routing discovery timed out'),
    stderrPreview: 'failed to refresh available models: request timed out',
  };
  expect(codexFailure(result, true)).toBe('codex_workspace_routing_failed');
  expect(codexFailure({ ...result, timedOut: true, signal: 'SIGKILL' }, false)).toBe(
    'codex_process_timeout',
  );
  const limited = failed('exceeded retry limit, last status: 429 Too Many Requests (private)');
  const unavailable = failed(JSON.stringify({ error: { code: 'model_not_found' } }));
  const classify = (stdoutPreview: string) => codexFailure({ ...result, stdoutPreview }, true);
  expect(classify(`{"type":"turn.started"}\n${limited}\n`)).toBe('codex_rate_limited');
  expect(classify(unavailable)).toBe('codex_model_unavailable');
  expect(codexFailure(result, false)).toBe('codex_process_failed');
  expect(codexFailure({ ...result, stdoutTruncated: true }, true)).toBe('codex_process_failed');
  expect(codexFailure({ ...result, signal: 'SIGTERM' }, true)).toBe('codex_process_failed');
  for (const stream of [
    '',
    'partial',
    failed('private message'),
    failed('{truncated'),
    `${limited}\n{"type":"turn.completed"}`,
    JSON.stringify({ type: 'error', message: '429 Too Many Requests' }),
  ]) {
    expect(classify(stream)).toBe('codex_process_failed');
  }
});

function fixture(mode: 'file' | 'inline' | 'rate-limited' | 'timeout' = 'file') {
  const dir = mkdtempSync(join(tmpdir(), 'adf-codex-'));
  const auth = join(dir, 'fixture-auth');
  mkdirSync(auth, { mode: 0o700 });
  writeFileSync(join(auth, 'auth.json'), 'debug-fixture', { mode: 0o600 });
  const secret = join(dir, 'synthetic-host-secret');
  writeFileSync(secret, 'fixture-only');
  const fake = join(dir, 'codex-offline-fixture');
  // Same benign offline model stand-in pattern as Stage2C. No network or real login.
  writeFileSync(
    fake,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
test -z "$OPENAI_API_KEY" || exit 1
test "$CODEX_HOME" != "${auth}" || exit 2
test "$(cat "$CODEX_HOME/auth.json")" = "debug-fixture" || exit 3
if cat "${secret}" >/dev/null 2>&1; then exit 4; fi
if touch "${dir}/forbidden" 2>/dev/null; then exit 5; fi
${mode === 'timeout' ? 'exec sleep 10' : ''}
if test "$2" = "--json"; then
  echo '{"type":"turn.failed","error":{"message":"429 Too Many Requests (private)"}}'
  exit 1
fi
if test -f codex-outputs.schema.json; then
  case "$*" in *"--output-schema "*" -s read-only "*) ;; *) exit 6 ;; esac
  test ! -e baseline || exit 7
  case "$(cat)" in *"[Input baseline contents]"*"source-text"*) ;; *) exit 8 ;; esac
  printf '%s' '{"candidate":"updated","strategy":"分块"}' > codex-last-message.txt
else
  printf isolated-workflow > candidate.cpp
fi
`,
    { mode: 0o700 },
  );
  const node: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'codex', version: 1 },
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate: { kind: 'file' } },
    outcomes: ['ok'],
    config: {
      executable: fake,
      instructions: 'offline fixture',
      ...(mode === 'rate-limited' ? { archiveSession: true } : {}),
      ...(mode === 'timeout' ? { timeoutMs: 250 } : {}),
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate.cpp' } },
      successOutcome: 'ok',
    },
  };
  const inline = mode === 'inline';
  const configured: ExecStepNode = inline
    ? {
        ...node,
        inputs: { baseline: { kind: 'file', required: true } },
        outputs: { ...node.outputs, strategy: { kind: 'text' } },
        config: {
          ...node.config,
          sandbox: 'read-only',
          inline: true,
          stdinInputs: ['baseline'],
          outputSpecs: {
            candidate: { kind: 'file', fromLastMessage: true },
            strategy: { kind: 'text', fromLastMessage: true },
          },
        },
      }
    : node;
  const policyPath = join(dir, 'policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [{ runner: node.runner, nodeDigest: digest(configured) }],
      debugCredentials: { codex: { CODEX_HOME: auth } },
    }),
    { mode: 0o600 },
  );
  const blobs = new BlobStore(dir);
  const comp = new Compiler(new PluginRegistry(), blobs, {
    toolchains: { codex: { executables: [fake] } },
  });
  return {
    dir,
    auth,
    node: configured,
    blobs,
    comp,
    runners: { codex: { executable: fake } },
    policy: loadHostPolicy(policyPath),
    request: {
      runId: 'offline-codex',
      key: 'one',
      manifestDigest: 'a'.repeat(64),
      role: 'generate',
      node: configured,
      inputs: {},
    },
  };
}

it('keeps Codex disabled for ordinary task worker construction and refuses an unqualified host', async () => {
  const f = fixture();
  expect(
    f.comp.registry.get(f.node.runner).validateConfig(f.node.config, { node: f.node }),
  ).toEqual([]);
  const store = new ReceiptStore(join(f.dir, 'receipts.sqlite'));
  try {
    const worker = createLocalWorker(f.comp, f.policy, f.blobs, store);
    await expect(worker.executeStep(f.request)).rejects.toThrow(/Unsupported/);
    if (!inspectIsolationCapabilities().agent.available) {
      const embedded = createLocalWorker(f.comp, f.policy, f.blobs, store, f.runners);
      await expect(embedded.executeStep(f.request)).rejects.toMatchObject({
        rpcError: { data: { code: 'debug_isolation_refused' } },
      });
      expect(existsSync(join(f.dir, 'workspaces'))).toBe(false);
    }
  } finally {
    store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it('rejects mixed Codex output modes, mounted files and hidden input ports', () => {
  const { comp, node, dir } = fixture('inline');
  try {
    const plugin = comp.registry.get(node.runner);
    expect(plugin.validateConfig(node.config, { node })).toEqual([]);
    for (const change of [
      { sandbox: 'workspace-write' },
      { inputFiles: { baseline: 'source' } },
      { stdinInputs: [] },
      {
        outputSpecs: {
          candidate: { kind: 'file', relativePath: 'code' },
          strategy: { kind: 'text', fromLastMessage: true },
        },
      },
    ])
      expect(plugin.validateConfig({ ...node.config, ...change }, { node })).not.toEqual([]);
    const inputs = { ...node.inputs, hidden: { kind: 'file' as const, required: true } };
    expect(plugin.validateConfig(node.config, { node: { ...node, inputs } })).not.toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('[os-agent] supervises the stock Codex adapter using offline output and real isolation', async () => {
  const f = fixture();
  expect(
    f.comp.registry.get(f.node.runner).validateConfig(f.node.config, { node: f.node }),
  ).toEqual([]);
  const store = new ReceiptStore(join(f.dir, 'receipts.sqlite'));
  try {
    const host = inspectIsolationCapabilities();
    if (!host.agent.available) throw new Error(host.agent.reason);
    expect(host.unisolated.selected).toBe(false);
    const worker = createLocalWorker(f.comp, f.policy, f.blobs, store, f.runners);
    const approved = {
      ...f.request,
      expectedEnvelopeDigest: worker.previewEnvelopeDigest(f.request),
    };
    await expect(worker.executeStep(f.request)).rejects.toThrow(/approved envelope/);
    await expect(
      worker.executeStep({ ...f.request, expectedEnvelopeDigest: '0'.repeat(64) }),
    ).rejects.toThrow(/Approval does not match the compiled envelope/);
    expect(await worker.queryStep(f.request)).toEqual({ state: 'absent' });
    const result = await worker.executeStep(approved);
    expect(result.outcome).toBe('ok');
    expect(f.blobs.read(result.outputs.candidate!.digest).toString()).toBe('isolated-workflow');
    const row = store.execution(f.request.runId, result.attemptId);
    expect(row).toMatchObject({
      phase: 'succeeded',
      runner_id: 'codex',
      envelope_digest: result.envelopeDigest,
    });
    expect(row?.supervisor_marker).toBeTruthy();
    const workspace = row!.workspace_path!;
    const actual =
      host.agent.backend === 'bubblewrap' ? join(workspace, '.adf-agent-work') : workspace;
    expect(existsSync(join(actual, '.adf-codex-home'))).toBe(false);
    expect(existsSync(join(f.dir, 'forbidden'))).toBe(false);
    expect(readFileSync(join(f.auth, 'auth.json'), 'utf8')).toBe('debug-fixture');
    await expect(worker.recoverStep(f.request)).rejects.toThrow(/approved envelope/);
    await expect(worker.recoverStep(approved)).resolves.toEqual(result);
    await expect(worker.executeStep(approved)).resolves.toEqual(result);
    expect(store.execution(f.request.runId, result.attemptId)).toEqual(row);
  } finally {
    store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 20000);

it('[os-agent] surfaces the Codex timeout while keeping the attempt fenced', async () => {
  const { comp, policy, blobs, runners, dir, request } = fixture('timeout');
  const store = new ReceiptStore(join(dir, 'receipts.sqlite'));
  try {
    const worker = createLocalWorker(comp, policy, blobs, store, runners);
    const approved = { ...request, expectedEnvelopeDigest: worker.previewEnvelopeDigest(request) };
    await expect(worker.executeStep(approved)).rejects.toThrow(
      /reconciliation.*codex_process_timeout/,
    );
    expect((await worker.queryStep(request)).state).toBe('needs_recovery');
    await expect(worker.recoverStep(approved)).rejects.toThrow(/reconciliation/);
    expect(store.attempts(request.runId, 0, 2)).toHaveLength(1);
    expect((await worker.queryStep(request)).state).toBe('needs_recovery');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

it('[os-agent] reports a terminal Codex rate limit without persisting the event', async () => {
  const { comp, policy, blobs, runners, dir, request } = fixture('rate-limited');
  const store = new ReceiptStore(join(dir, 'receipts.sqlite'));
  try {
    const worker = createLocalWorker(comp, policy, blobs, store, runners);
    const expectedEnvelopeDigest = worker.previewEnvelopeDigest(request);
    await expect(worker.executeStep({ ...request, expectedEnvelopeDigest })).rejects.toThrow(
      /codex_rate_limited$/,
    );
    const attempts = store.attempts(request.runId, 0, 2);
    expect(attempts).toHaveLength(1);
    const row = store.execution(request.runId, attempts[0]!.attemptId);
    expect(row?.phase).toBe('failed');
    const workspace = row!.workspace_path!;
    expect(readFileSync(join(workspace, '.adf-stdout'), 'utf8')).toBe('');
    expect(readFileSync(join(workspace, '.adf-supervisor-result.json'), 'utf8')).not.toContain(
      'private',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

it('[os-agent] freezes inline Codex inputs and publishes code and strategy as separate artifacts', async () => {
  const fixtureRun = fixture('inline');
  const { dir, comp, policy, blobs, runners } = fixtureRun;
  const store = new ReceiptStore(join(dir, 'receipts.sqlite'));
  try {
    const worker = createLocalWorker(comp, policy, blobs, store, runners);
    const source = await blobs.putBytes(Buffer.from('source-text'));
    const baseline = {
      id: 'source',
      version: 1,
      digest: source.digest,
      kind: 'file' as const,
      producerAttemptId: null,
      parents: [],
    };
    const request = { ...fixtureRun.request, inputs: { baseline } };
    const approved = { ...request, expectedEnvelopeDigest: worker.previewEnvelopeDigest(request) };
    const result = await worker.executeStep(approved);
    expect(result.outcome).toBe('ok');
    expect(blobs.read(result.outputs.candidate!.digest).toString()).toBe('updated');
    expect(blobs.read(result.outputs.strategy!.digest).toString()).toBe('分块');
    expect(result.outputs.candidate!.parents).toMatchObject([{ digest: source.digest }]);
    await expect(worker.recoverStep(approved)).resolves.toEqual(result);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
