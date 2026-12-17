import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest, type ExecStepNode } from '@adf/kernel';
import { expect, it } from 'vitest';
import { Compiler } from '../src/compiler.js';
import { hostPython } from '../src/execution/host-tools.js';
import { NativeReceipts } from '../src/native/receipts.js';
import { NativeSupervisedShell } from '../src/native/supervised-shell.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { loadHostPolicy } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';

it('reuses one stock supervised process after losing its result before the native receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-native-supervised-'));
  const database = join(dir, 'native.sqlite');
  let store = new NativeReceipts(database);
  try {
    const source = await makeFixture(dir);
    const first = new NativeSupervisedShell(source.compiler, source.policy, source.blobs, store);
    const finish = store.finishProcess.bind(store);
    store.finishProcess = () => {
      throw new Error('simulate result handoff loss');
    };
    await expect(first.executeStep(source.request)).rejects.toThrow('simulate result handoff loss');
    store.finishProcess = finish;
    const digest = computeCanonicalDigest([
      'native-process/v1',
      source.request.runId,
      source.request.key,
    ]);
    const attemptId = `attempt-${digest}`;
    const before = store.execution(source.request.runId, attemptId);
    expect(before?.phase).toBe('launched');
    expect(before?.supervisor_marker).toBeTruthy();
    store.close();

    store = new NativeReceipts(database);
    const next = new NativeSupervisedShell(source.compiler, source.policy, source.blobs, store);
    const result = await next.executeStep(source.request);
    expect(result.outcome).toBe('ok');
    expect(result.attemptId).toBe(attemptId);
    expect(source.blobs.read(result.outputs.result!.digest).toString()).toBe('fixture:hello');
    await expect(next.executeStep(source.request)).resolves.toEqual(result);
    expect(store.execution(source.request.runId, attemptId)).toMatchObject({
      phase: 'succeeded',
      launch_token: before?.launch_token,
      supervisor_marker: before?.supervisor_marker,
    });
    await expect(
      next.executeStep({ ...source.request, manifestDigest: 'f'.repeat(64) }),
    ).rejects.toThrow(/binding conflict/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

async function makeFixture(dir: string) {
  const blobs = new BlobStore(dir);
  const { digest } = await blobs.putBytes(Buffer.from('hello'));
  const compiler = new Compiler(new PluginRegistry(), blobs);
  const node: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    inputs: { source: { kind: 'file', required: true } },
    outputs: { result: { kind: 'file' } },
    outcomes: ['ok'],
    config: {
      executable: hostPython(),
      args: [
        '-I',
        '-c',
        'from pathlib import Path; import sys; p=Path(sys.argv[2]); p.open("x").write("fixture:"+Path(sys.argv[1]).read_text())',
        '{{input.source}}',
        '{{output.result}}',
      ],
      inputFiles: { source: 'source.txt' },
      outputSpecs: { result: { kind: 'file', relativePath: 'result.txt' } },
      successOutcome: 'ok',
      timeoutMs: 5000,
    },
  };
  const policyPath = join(dir, 'owner-policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [{ runner: node.runner, nodeDigest: computeCanonicalDigest(node) }],
    }),
  );
  return {
    blobs,
    compiler,
    policy: loadHostPolicy(policyPath),
    request: {
      runId: 'native-supervisor-fixture',
      key: 'one-copy',
      manifestDigest: 'a'.repeat(64),
      node,
      role: 'reproduce',
      inputs: {
        source: {
          id: 'source',
          version: 1,
          digest,
          kind: 'file' as const,
          producerAttemptId: null,
          parents: [],
        },
      },
    },
  };
}
