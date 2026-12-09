import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest, type ExecStepNode, type WorkflowBundle } from '@adf/kernel';
import { RpcServer } from '@adf/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bundle, edge, graph } from '../../../fixtures/templates/kernel.js';
import { DriverService } from '../src/driver.js';
import { assertTrustedOnlyBundle, loadHostPolicy } from '../src/policy.js';
import { bundleFor, router } from './fixtures/workflow.js';

let directory: string;
let driver: DriverService | undefined;
let sequence = 0;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'adf-trusted-only-'));
});
afterEach(async () => {
  await driver?.waitForIdle();
  driver?.close();
  driver = undefined;
  rmSync(directory, { recursive: true, force: true });
});

function policy(bundles: readonly WorkflowBundle[], nodes: readonly ExecStepNode[] = []) {
  const path = join(directory, 'policy.json');
  writeFileSync(
    path,
    JSON.stringify({
      deployment: 'trusted-only',
      trustedBundles: bundles.map(item => item.bundleDigest),
      trustedExecution: nodes.map(node => ({
        runner: node.runner,
        nodeDigest: computeCanonicalDigest(node),
      })),
    }),
  );
  return loadHostPolicy(path);
}

async function serverFor(service: DriverService) {
  const server = new RpcServer(service);
  const call = async (method: string, params: Record<string, unknown>) =>
    (await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params }))!;
  const initialized = await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'fixture', version: '1', language: 'typescript' },
  });
  return { call, initialized };
}

const file = { kind: 'file' } as const;
const copy: ExecStepNode = {
  kind: 'exec',
  runner: { id: 'shell-exec', version: 1 },
  inputs: { source: { ...file, required: true } },
  outputs: { copy: file },
  outcomes: ['ok'],
  config: {
    executable: '/bin/cp',
    args: ['{{input.source}}', '{{output.copy}}'],
    inputFiles: { source: 'source.bin' },
    outputSpecs: { copy: { ...file, relativePath: 'copy.bin' } },
    successOutcome: 'ok',
  },
};

function fileWorkflow(node = copy): WorkflowBundle {
  return bundle(
    graph(
      'copy',
      { copy: node },
      [edge('copy', 'ok', 'done', true)],
      { done: { outputs: { copy: file } } },
      { source: file },
    ),
  );
}

function runParams(workflow: WorkflowBundle, runMode: 'production' | 'debug', runId: string) {
  return {
    runId,
    runMode,
    bundle: workflow,
    parameters: { route: { score: 12 } },
    entryArtifacts: {},
    idempotencyKey: runId,
  };
}

it('requires exact host policy and leaves standard configuration compatible', () => {
  const path = join(directory, 'policy.json');
  for (const invalid of [
    { deployment: 'full-access', trustedExecution: [] },
    { deployment: 'trusted-only', trustedExecution: [] },
    { deployment: 'trusted-only', trustedExecution: [], trustedBundles: ['*'] },
    { trustedExecution: [], trustedBundles: [] },
  ]) {
    writeFileSync(path, JSON.stringify(invalid));
    expect(() => loadHostPolicy(path)).toThrow('Invalid host execution policy');
  }
  writeFileSync(path, JSON.stringify({ trustedExecution: [] }));
  expect(loadHostPolicy(path).trustedOnly).toBeUndefined();
});

it.each(['production', 'debug'] as const)(
  'runs an approved real data-file copy in %s',
  async runMode => {
    const workflow = fileWorkflow();
    driver = new DriverService({ dataDir: join(directory, 'data'), ...policy([workflow], [copy]) });
    const { call, initialized } = await serverFor(driver);
    expect(initialized).toMatchObject({ result: { deployment: 'trusted-only' } });
    const bytes = Buffer.from('data that is never executed');
    const { digest } = await driver.blobs.putBytes(bytes);
    expect(
      await call('run', {
        ...runParams(workflow, runMode, 'copy'),
        entryArtifacts: {
          source: {
            ...file,
            id: 'source',
            version: 1,
            digest,
            parents: [],
            producerAttemptId: null,
          },
        },
      }),
    ).toMatchObject({ result: { accepted: true } });
    await driver.waitForIdle();
    expect(await call('inspect', { runId: 'copy' })).toMatchObject({
      result: { run: { status: 'completed' }, outputs: { copy: { digest } } },
    });
  },
);

it.each(['production', 'debug'] as const)(
  'rejects unapproved bundles even when RPC requests another deployment (%s)',
  async runMode => {
    const workflow = bundleFor();
    driver = new DriverService({ dataDir: join(directory, 'data'), ...policy([]) });
    const { call } = await serverFor(driver);
    expect(
      await call('run', { ...runParams(workflow, runMode, 'denied'), deployment: 'standard' }),
    ).toMatchObject({
      error: { message: 'trusted-only: bundle digest is not approved by the host' },
    });
    expect(await call('inspect', {})).toMatchObject({ result: { runs: [] } });
  },
);

it('rejects arbitrary commands, Agent and Candidate even if host digests are approved', () => {
  const variants: ExecStepNode[] = [
    { ...copy, config: { ...copy.config, executable: '/bin/sh' } },
    { ...copy, config: { ...copy.config, args: ['-R', '{{input.source}}', '{{output.copy}}'] } },
    { ...copy, config: { ...copy.config, args: ['{{input.source}}', '/tmp/elsewhere'] } },
    { ...copy, runner: { id: 'codex', version: 1 } },
    { ...copy, runner: { id: 'agy', version: 1 } },
    { ...copy, runner: { id: 'shell-evaluator', version: 1 } },
  ];
  for (const node of variants) {
    const workflow = fileWorkflow(node);
    expect(() =>
      assertTrustedOnlyBundle(policy([workflow], [node]).trustedOnly!, workflow),
    ).toThrow('runner or command is not an approved deterministic host operation');
  }
  const workflow = fileWorkflow();
  expect(() => assertTrustedOnlyBundle(policy([workflow]).trustedOnly!, workflow)).toThrow(
    'not an approved',
  );
});

it('does not allow a restricted owner to open a data directory with incompatible unfinished runs', async () => {
  const dataDir = join(directory, 'data');
  driver = new DriverService({ dataDir });
  const { call } = await serverFor(driver);
  expect(await call('run', runParams(bundleFor(), 'production', 'pending'))).toMatchObject({
    result: { status: 'running' },
  });
  driver.close();
  driver = undefined;
  expect(() => new DriverService({ dataDir, ...policy([]) })).toThrow(
    'bundle digest is not approved',
  );
  // A failed profile switch must release the owner lock and preserve the run.
  driver = new DriverService({ dataDir });
  const reopened = await serverFor(driver);
  expect(await reopened.call('inspect', { runId: 'pending' })).toMatchObject({
    result: { run: { status: 'running' } },
  });
});

it('admits an approved router in both run modes without external commands', async () => {
  const workflow = bundleFor({ route: router(undefined, 'auto') });
  driver = new DriverService({ dataDir: join(directory, 'data'), ...policy([workflow]) });
  const { call } = await serverFor(driver);
  expect(await call('run', runParams(workflow, 'production', 'prod'))).toMatchObject({
    result: { status: 'completed' },
  });
  expect(await call('run', runParams(workflow, 'debug', 'debug'))).toMatchObject({
    result: { status: 'completed' },
  });
});

it('rejects unapproved drafts before fork or preview and allows approved explicit submit', async () => {
  const workflow = bundleFor();
  const draft = bundleFor({ route: router(undefined, 'auto') });
  driver = new DriverService({ dataDir: join(directory, 'data'), ...policy([workflow]) });
  const { call } = await serverFor(driver);
  await call('run', runParams(workflow, 'production', 'source'));
  const fork = {
    sourceRunId: 'source',
    checkpointId: 'unused',
    draftBundle: draft,
    newRunId: 'fork',
    idempotencyKey: 'fork',
  };
  expect(await call('fork', fork)).toMatchObject({
    error: { message: 'trusted-only: bundle digest is not approved by the host' },
  });
  expect(await call('preview', { ...fork, mode: 'draft' })).toMatchObject({
    error: { message: 'trusted-only: bundle digest is not approved by the host' },
  });
  expect(
    await call('submit', {
      runId: 'source',
      actorId: 'operator',
      idempotencyKey: 'submit',
      targetActivationId: 'source:activation:2',
    }),
  ).toMatchObject({ result: { status: 'completed' } });
});

it.each(['-f', '-s'])('runs an approved fixed file check (%s)', async flag => {
  const check: ExecStepNode = {
    ...copy,
    outputs: {},
    config: {
      executable: '/bin/test',
      args: [flag, '{{input.source}}'],
      inputFiles: { source: 'source.bin' },
      outputSpecs: {},
      successOutcome: 'ok',
    },
  };
  const workflow = bundle(
    graph(
      'check',
      { check },
      [edge('check', 'ok', 'done', true)],
      { done: { outputs: {} } },
      { source: file },
    ),
  );
  driver = new DriverService({ dataDir: join(directory, 'data'), ...policy([workflow], [check]) });
  const { call } = await serverFor(driver);
  const { digest } = await driver.blobs.putBytes(Buffer.from('fixture'));
  expect(
    await call('run', {
      ...runParams(workflow, 'debug', 'check'),
      entryArtifacts: {
        source: { ...file, id: 'source', version: 1, digest, parents: [], producerAttemptId: null },
      },
    }),
  ).toMatchObject({ result: { accepted: true } });
  await driver.waitForIdle();
  expect(await call('inspect', { runId: 'check' })).toMatchObject({
    result: { run: { status: 'completed' } },
  });
});
