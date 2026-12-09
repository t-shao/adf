import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { CompareResult, InspectRunResult, RpcResponse } from '@adf/protocol';
import type { ControlledExperimentSpec } from '@adf/runtime';
import { hostPython as testPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import { canonicalJson, computeCanonicalDigest } from '../../kernel/src/index.js';
import { preLoopWorkflow } from '../../runtime/tests/fixtures/compare-workflow.js';
import {
  FIXTURE_ISOLATION,
  registerNumericVerifier,
} from '../../runtime/tests/fixtures/offline-host.js';
import { parseCli, RpcClient } from '../src/index.js';
import { serveStudioHttp } from '../src/web/server.js';
import { connectFixtureRpc, openFixtureOwner } from './fixtures/offline-rpc.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
type Call = (method: string, params: Record<string, unknown>) => Promise<RpcResponse>;
interface LaunchConnection {
  call: Call;
  close(): Promise<void>;
  seedProduction?: (params: Record<string, unknown>) => Promise<void>;
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

async function launchFixture(
  mode: 'serve-stdio' | 'web',
  args: string[],
): Promise<LaunchConnection> {
  const options = parseCli([mode, ...args]).webOptions;
  const owner = await openFixtureOwner(options);
  const connection = connectFixtureRpc(owner);
  const initialize = async (client: RpcClient) => {
    const result = await client.call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'stage3a1-offline', version: '1', language: 'typescript' },
    });
    expect(result).toHaveProperty('result');
  };
  await initialize(connection.client);
  const close = async () => {
    await connection.close();
    await owner.waitForIdle();
    owner.close();
  };
  if (mode === 'serve-stdio')
    return { call: connection.client.call.bind(connection.client), close };
  const web = await serveStudioHttp(options, connection.client, {
    policySynced: true,
    policySecrets: [],
    agentIsolationEvidence: () => FIXTURE_ISOLATION,
    close,
  });
  const origin = `http://127.0.0.1:${web.port}`;
  let sequence = 0;
  const call: Call = async (method, params) => {
    const response = await fetch(`${origin}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ADF-Session-Token': web.sessionToken,
        Origin: origin,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as RpcResponse;
  };
  // The Web endpoint remains debug-only. Seed production through a separate
  // genuine RPC session on the fixture owner, rather than through HTTP.
  const seedProduction = async (params: Record<string, unknown>) => {
    const seed = connectFixtureRpc(owner);
    try {
      await initialize(seed.client);
      expect(await seed.client.call('run', params)).toHaveProperty('result');
    } finally {
      await seed.close();
    }
  };
  return { call, close: web.close, seedProduction };
}

async function launch(mode: 'serve-stdio' | 'web', args: string[]): Promise<LaunchConnection> {
  const child = spawn(process.execPath, [bin, mode, ...args]);
  const exited = new Promise<number | null>(resolve => child.once('close', resolve));
  const close = async () => {
    if (mode === 'web') {
      child.kill('SIGTERM');
    } else {
      child.stdin.end();
    }
    expect(await exited).toBe(0);
  };
  if (mode === 'serve-stdio') {
    const client = new RpcClient(child);
    await client.call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'stage3a1', version: '1', language: 'typescript' },
    });
    return { call: client.call.bind(client), close };
  }
  const lines = createInterface({ input: child.stderr });
  let origin: string | undefined;
  let token: string | undefined;
  let sequence = 0;
  for await (const line of lines) {
    const match = /^(http:\/\/127\.0\.0\.1:\d+)\/#token=([0-9a-f]+)$/.exec(line);
    if (match) {
      [, origin, token] = match;
      break;
    }
  }
  if (!origin || !token) {
    await exited;
    throw new Error('Web Studio did not start');
  }
  const call: Call = async (method, params) => {
    const response = await fetch(`${origin}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ADF-Session-Token': token!,
        Origin: origin!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as RpcResponse;
  };
  return { call, close };
}

async function result<Result>(call: Call, method: string, params: Record<string, unknown>) {
  const response = await call(method, params);
  if ('error' in response) {
    throw new Error(JSON.stringify(response.error));
  }
  return response.result as Result;
}

async function put(call: Call, content: string) {
  const stored = await result<{ digest: string }>(call, 'blob.put', {
    contentBase64: Buffer.from(content).toString('base64'),
  });
  expect(stored.digest).toBe(digest(content));
  return stored.digest;
}

async function submitAndWait(call: Call, runId: string) {
  const state = await result<InspectRunResult>(call, 'inspect', { runId });
  const activation = state.waitingReasons.find(reason => reason.code === 'awaiting_submit');
  if (!activation || !('activationId' in activation)) {
    throw new Error('Missing explicit activation');
  }
  const preview = await result<{ envelopeDigest: string }>(call, 'preview', {
    mode: 'activation',
    runId,
    targetActivationId: activation.activationId,
  });
  await result(call, 'submit', {
    runId,
    actorId: 'stage3a1',
    idempotencyKey: `submit-${runId}`,
    targetActivationId: activation.activationId,
    expectedEnvelopeDigest: preview.envelopeDigest,
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    const state = await result<InspectRunResult>(call, 'inspect', { runId });
    if (state.run.status === 'completed') {
      return;
    }
    if (state.run.status === 'failed') {
      throw new Error(`External run failed: ${JSON.stringify(state.waitingReasons)}`);
    }
    await setTimeout(50);
  }
  throw new Error('Run did not complete');
}

it('forwards owner-only options without including them in command params', () => {
  const parsed = parseCli([
    'inspect',
    '--policy-file',
    '/tmp/policy.json',
    '--agy-executable',
    '/tmp/a',
    '--agy-executable',
    '/tmp/b',
    '--run-id',
    'run',
  ]);
  expect(parsed.params).toStrictEqual({ runId: 'run' });
  expect(parsed.driverArgs.slice(2)).toStrictEqual([
    '--agy-executable',
    '/tmp/a',
    '--agy-executable',
    '/tmp/b',
    '--policy',
    '/tmp/policy.json',
  ]);
  expect(parsed.webOptions).toMatchObject({
    policyPath: '/tmp/policy.json',
    trustedAgyExecutables: ['/tmp/a', '/tmp/b'],
  });
});

async function verifyOwnerPolicy(
  mode: 'serve-stdio' | 'web',
  configured: boolean,
  useFixture: boolean,
) {
  const directory = mkdtempSync(join(tmpdir(), 'adf-stage3-'));
  const verifier = [
    'import json, os, sys, pathlib',
    "assert not any(name in os.environ for name in ('OPENAI_API_KEY', 'CODEX_HOME', 'AGY_HOME', 'GEMINI_API_KEY'))",
    'pathlib.Path(sys.argv[4]).write_text(json.dumps({"hardGatePassed":True,"metrics":{"score":int(pathlib.Path(sys.argv[1]).read_text())}}))',
  ].join('\n');
  if (useFixture) registerNumericVerifier(verifier, { alwaysPass: true });
  const manifest = canonicalJson({
    verifierDigest: digest(verifier),
    testSetDigest: digest('[]'),
    referenceOutputDigest: digest('[]'),
    toolchain: { version: 'offline', verifierExecutable: testPython() },
    compilerArgs: [],
    metric: 'score',
    direction: 'maximize',
    aggregation: 'single',
  });
  const manifestDigest = digest(manifest);
  const baseline = preLoopWorkflow(manifestDigest, 10);
  const proposed = preLoopWorkflow(manifestDigest, 13);
  const untrusted = preLoopWorkflow(manifestDigest, 10, 1, '/usr/bin/true');
  const rules = [baseline, proposed].flatMap(bundle =>
    Object.values(bundle.graphs).flatMap(graph =>
      Object.values(graph.nodes).flatMap(node =>
        node.kind === 'exec' && node.runner.id !== 'builtin:router'
          ? [{ runner: node.runner, nodeDigest: computeCanonicalDigest(node) }]
          : [],
      ),
    ),
  );
  const policy = {
    trustedExecution: rules,
    trustedEvaluators: [digest(verifier)],
    debugCredentials: {
      codex: { OPENAI_API_KEY: 'fixture', CODEX_HOME: '/fixture' },
      agy: { AGY_HOME: '/fixture', GEMINI_API_KEY: 'fixture' },
    },
  };
  const policyPath = join(directory, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(policy), { mode: 0o600 });
  const args = ['--data-dir', join(directory, 'data')];
  if (configured) {
    args.push('--policy', policyPath, '--agy-executable', '/fixture/agy');
  }
  const connection = await (useFixture ? launchFixture(mode, args) : launch(mode, args));
  const { call, close } = connection;
  try {
    await put(call, verifier);
    await put(call, '[]');
    await put(call, manifest);
    const source = {
      runId: 'source',
      runMode: 'production',
      bundle: baseline,
      parameters: { route: { score: 12 } },
      entryArtifacts: {},
      idempotencyKey: 'source',
    };
    if (mode === 'web' && connection.seedProduction) {
      await connection.seedProduction(source);
    } else if (mode === 'web') {
      // Seed production explicitly from the host CLI, never through Web RPC.
      execFileSync(process.execPath, [
        bin,
        'run',
        ...args,
        '--run-mode',
        'production',
        '--params',
        JSON.stringify(source),
        '--json',
      ]);
    } else {
      await result(call, 'run', source);
    }
    const state = await result<InspectRunResult>(call, 'inspect', { runId: 'source' });
    const checkpoint = Object.values(state.checkpoints).find(
      item => item.completedNodeId === 'prepare_baseline',
    )!;
    const spec: ControlledExperimentSpec = {
      experimentId: 'public',
      sourceRunId: 'source',
      sourceCheckpointId: checkpoint.checkpointId,
      sourceEventSeq: checkpoint.sourceEventSeq,
      sourceBundleDigest: checkpoint.sourceBundleDigest,
      targetLoopPath: [],
      targetLoopNodeId: 'search',
      evalSpecManifestDigest: manifestDigest,
      permissionPolicyDigest: computeCanonicalDigest({ trustedExecution: true }),
      reportSelectionPolicy: 'final_incumbent_fresh_only',
      evalGateSpec: {
        gateId: 'score',
        evalSpecDigest: manifestDigest,
        objectiveMetric: 'score',
        direction: 'maximize',
        minImprovement: 2,
      },
    };
    const experimentSpecDigest = await put(call, canonicalJson(spec));
    const fork = (runId: string, draftBundle: typeof baseline, extra = {}) =>
      call('fork', {
        newRunId: runId,
        draftBundle,
        sourceRunId: 'source',
        checkpointId: checkpoint.checkpointId,
        experimentSpecDigest,
        idempotencyKey: runId,
        ...extra,
      });
    expect(
      await fork('blocked', configured ? untrusted : baseline, {
        policy,
        trustedExecution: true,
        debugCredentials: policy.debugCredentials,
        trustedAgyExecutables: ['/fixture/agy'],
      }),
    ).toMatchObject({ error: { data: { code: 'debug_isolation_refused' } } });
    if (configured) {
      expect(await fork('blocked-arguments', preLoopWorkflow(manifestDigest, 99))).toMatchObject({
        error: { data: { code: 'debug_isolation_refused' } },
      });
      for (const [runId, draftBundle] of [
        ['baseline', baseline],
        ['proposed', proposed],
      ] as const) {
        expect(await fork(runId, draftBundle)).toHaveProperty('result');
        await submitAndWait(call, runId);
      }
      expect(
        await result<CompareResult>(call, 'compare', {
          experimentSpecDigest,
          baselineRunId: 'baseline',
          proposedRunId: 'proposed',
        }),
      ).toMatchObject({ comparable: true, reasons: [], verdict: { decision: 'accept' } });
    }
  } finally {
    await close();
    rmSync(directory, { recursive: true, force: true });
  }
}

it(
  '[os-candidate] enforces owner policy through serve-stdio (real verifier and credential boundary)',
  () => verifyOwnerPolicy('serve-stdio', true, false),
  20000,
);
it(
  '[os-candidate] enforces owner policy through Web (real verifier and credential boundary)',
  () => verifyOwnerPolicy('web', true, false),
  20000,
);

it.each(['serve-stdio', 'web'] as const)(
  'enforces owner policy through %s (offline fixture)',
  mode => verifyOwnerPolicy(mode, true, true),
  20000,
);

it.each(['serve-stdio', 'web'] as const)(
  'enforces owner policy through %s (unconfigured owner)',
  mode => verifyOwnerPolicy(mode, false, false),
  20000,
);
