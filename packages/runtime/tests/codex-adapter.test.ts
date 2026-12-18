import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { expect, it } from 'vitest';
import { Compiler } from '../src/compiler.js';
import { inspectIsolationCapabilities } from '../src/execution/isolation.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { loadHostPolicy } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { ReceiptStore } from '../src/storage/receipt-store.js';
import { createLocalWorker } from '../src/worker/local-backend.js';

function fixture() {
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
printf isolated-workflow > candidate.cpp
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
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate.cpp' } },
      successOutcome: 'ok',
    },
  };
  const policyPath = join(dir, 'policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [{ runner: node.runner, nodeDigest: digest(node) }],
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
    node,
    blobs,
    comp,
    runners: { codex: { executable: fake } },
    policy: loadHostPolicy(policyPath),
    request: {
      runId: 'offline-codex',
      key: 'one',
      manifestDigest: 'a'.repeat(64),
      role: 'generate',
      node,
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
