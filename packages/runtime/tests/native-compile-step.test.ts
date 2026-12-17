import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest, type ExecStepNode } from '@adf/kernel';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Compiler } from '../src/compiler.js';
import { validateStepOutputs } from '../src/execution/validate-step-outputs.js';
import { compileNativeStep } from '../src/native/compile-step.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { loadHostPolicy } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';

const shell: ExecStepNode = {
  kind: 'exec',
  runner: { id: 'shell-exec', version: 1 },
  config: {
    executable: 'python3',
    args: ['-c', 'print(42)'],
    successOutcome: 'ok',
    outputSpecs: {},
  },
  inputs: { src: { kind: 'file', required: true } },
  outputs: {},
  outcomes: ['ok'],
};

let path: string;
let blobs: BlobStore;
let compiler: Compiler;
const baseline = { runMode: 'debug', parameters: {} } as const;

beforeEach(() => {
  path = mkdtempSync(join(tmpdir(), 'adf-native-compile-'));
  blobs = new BlobStore(path);
  compiler = new Compiler(new PluginRegistry(), blobs);
});
afterEach(() => rmSync(path, { recursive: true, force: true }));

function allow(node: ExecStepNode) {
  const file = join(path, 'policy.json');
  writeFileSync(
    file,
    JSON.stringify({
      trustedExecution: [{ runner: node.runner, nodeDigest: computeCanonicalDigest(node) }],
    }),
  );
  return loadHostPolicy(file);
}

it('uses the stock compiler and output contract without a workflow bundle', async () => {
  const stored = await blobs.putBytes(Buffer.from('source'));
  const src = {
    id: 'source',
    version: 1,
    digest: stored.digest,
    kind: 'file' as const,
    producerAttemptId: null,
    parents: [],
  };
  const { envelope, bindings } = compileNativeStep(compiler, allow(shell), blobs, {
    nodeId: 'reproduce',
    node: shell,
    baseline,
    artifacts: { src },
  });
  expect(envelope.plugin).toEqual(shell.runner);
  expect(envelope.toolPermissions).toMatchObject({ trustedExecution: true });
  expect(envelope.inputs).toEqual(bindings);
  expect(envelope.payload.config).toEqual(shell.config);
  expect(() =>
    validateStepOutputs(compiler, shell, 'attempt', {
      status: 'succeeded',
      outcome: 'ok',
      outputs: {},
    }),
  ).not.toThrow();
  expect(() =>
    validateStepOutputs(compiler, shell, 'attempt', {
      status: 'succeeded',
      outcome: 'other',
      outputs: {},
    }),
  ).toThrow(/undeclared outcome/);
});

it('requires precise host admission and refuses forged or absent bindings', async () => {
  const policy = allow(shell);
  const request = { nodeId: 'reproduce', node: shell, baseline, artifacts: {} };
  expect(() =>
    compileNativeStep(compiler, policy, blobs, {
      ...request,
      node: { ...shell, config: { ...shell.config, args: ['-c', 'print(99)'] } },
    }),
  ).toThrow(/authorized host node/);
  expect(() => compileNativeStep(compiler, policy, blobs, request)).toThrow(
    /Invalid execution binding/,
  );
  expect(() =>
    compileNativeStep(compiler, policy, blobs, {
      ...request,
      artifacts: {
        src: {
          id: 'missing',
          version: 1,
          digest: '5'.repeat(64),
          kind: 'file',
          producerAttemptId: null,
          parents: [],
        },
      },
    }),
  ).toThrow();
});

it('does not accept artifacts from a different parent lineage', async () => {
  const node = {
    ...shell,
    inputs: {
      src: shell.inputs.src!,
      diagnosed: {
        kind: 'file' as const,
        required: true,
        lineageMatch: ['src'],
      },
    },
  };
  const stored = await blobs.putBytes(Buffer.from('source'));
  const src = {
    id: 'source',
    version: 1,
    digest: stored.digest,
    kind: 'file' as const,
    producerAttemptId: null,
    parents: [],
  };
  const diagnosed = {
    ...src,
    id: 'diagnosed',
    producerAttemptId: 'previous',
    parents: [{ id: 'source', version: 1, digest: 'f'.repeat(64) }],
  };
  expect(() =>
    compileNativeStep(compiler, allow(node), blobs, {
      nodeId: 'fix',
      node,
      baseline,
      artifacts: { src, diagnosed },
    }),
  ).toThrow(/Invalid execution lineage/);
});
