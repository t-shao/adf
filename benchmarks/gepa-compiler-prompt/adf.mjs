import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { RpcClient } from '../../packages/cli/dist-archive/legacy-entry.js';
import { canonicalJson, computeCanonicalDigest } from '../../packages/kernel/dist/index.js';
import { get, put, readEvents } from '../stage3a-benchmark-a-real/host.mjs';
import { experimentPath, source, sourceDigest, timeoutMs } from './workflow.mjs';

async function connect(dataDir, args, clientName = 'gepa-compiler-prompt') {
  const env = { ...process.env };
  for (const secret of [
    'ADF_CODEX_API_KEY',
    'GEPA_REFLECTION_API_KEY',
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'CODEX_ACCESS_TOKEN',
    'CODEX_HOME',
  ]) {
    delete env[secret];
  }
  const child = spawn(
    process.execPath,
    [
      experimentPath('../../packages/cli/dist-archive/legacy-bin.js'),
      'serve-stdio',
      '--data-dir',
      dataDir,
      ...args,
    ],
    { env },
  );
  const exit = new Promise(resolve => child.once('close', resolve));
  const client = new RpcClient(child);
  let attached = false;
  child.stderr.on('data', chunk => {
    if (chunk.toString().includes('attaching to the existing Driver owner')) attached = true;
  });
  const call = async (method, params) => {
    const response = await client.call(method, params);
    if ('error' in response) throw new Error(JSON.stringify(response.error));
    assert(!attached, 'Experiment requires its own ADF Driver and exact node policy');
    return client.resolveResult(response.result);
  };
  const close = async () => {
    child.stdin.end();
    assert.equal(await exit, 0);
  };
  try {
    const init = await call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: clientName, version: '1', language: 'javascript' },
    });
    assert.equal(init.protocolVersion, 'adf.rpc/v1');
    assert.equal(init.deployment, undefined, 'Experiment requires the standard ADF deployment');
    return { call, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withDriver(host, bundles, action) {
  const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-policy-'));
  const policy = join(directory, 'policy.json');
  try {
    const rules = new Map();
    for (const bundle of bundles) {
      for (const graph of Object.values(bundle.graphs)) {
        for (const node of Object.values(graph.nodes)) {
          if (node.kind !== 'exec') continue;
          const nodeDigest = computeCanonicalDigest(node);
          rules.set(nodeDigest, { nodeDigest, runner: node.runner });
        }
      }
    }
    writeFileSync(
      policy,
      canonicalJson({
        trustedExecution: [...rules.values()],
        trustedEvaluators: [host.verifierDigest],
        ...(host.credentials ? { debugCredentials: { codex: host.credentials } } : {}),
      }),
      { mode: 0o600 },
    );
    const args = ['--policy', policy];
    if (host.settings?.executable) args.push('--codex-executable', host.settings.executable);
    const driver = await (host.connect ?? connect)(host.dataDir, args, host.clientName);
    try {
      rmSync(policy);
      return await action(driver.call);
    } finally {
      await driver.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

export async function upload(call, workload, prompts) {
  for (const content of [
    source,
    workload.verifier,
    workload.testSet,
    workload.expected,
    workload.manifest,
    ...prompts,
  ]) {
    await put(call, content);
  }
}

const stopped = state =>
  ['completed', 'failed', 'cancelled', 'stopped'].includes(state.run.status) ||
  state.waitingReasons.some(reason =>
    ['compile_failed', 'attempt_failed', 'missing_required_input', 'lineage_mismatch'].includes(
      reason.code,
    ),
  );

async function wait(call, runId, ready) {
  const deadline = Date.now() + timeoutMs + 300_000;
  while (Date.now() < deadline) {
    const state = await call('inspect', { runId });
    if (ready(state) || stopped(state)) return state;
    await setTimeout(50);
  }
  throw new Error(`Timeout waiting for ${runId}; its budget charge remains spent`);
}

const awaiting = (state, nodeId) =>
  state.waitingReasons.find(
    reason => reason.code === 'awaiting_submit' && reason.nodeId === nodeId,
  );

async function submit(call, runId, state, nodeId, verify) {
  const { activationId } = awaiting(state, nodeId);
  const preview = await call('preview', {
    mode: 'activation',
    runId,
    targetActivationId: activationId,
  });
  assert.equal(preview.status, 'compiled');
  verify?.(preview.envelope);
  await call('submit', {
    runId,
    actorId: 'gepa-compiler-prompt',
    idempotencyKey: activationId,
    targetActivationId: activationId,
    expectedEnvelopeDigest: preview.envelopeDigest,
  });
}

export async function checkpointB(call, sourceRunId, bundle) {
  await call('run', {
    runId: sourceRunId,
    idempotencyKey: sourceRunId,
    runMode: 'debug',
    bundle,
    parameters: {},
    entryArtifacts: {
      source: {
        id: 'source',
        version: 1,
        digest: sourceDigest,
        kind: 'file',
        producerAttemptId: null,
        parents: [],
      },
    },
  });
  const state = await wait(
    call,
    sourceRunId,
    current => awaiting(current, 'A') || awaiting(current, 'C'),
  );
  if (awaiting(state, 'A')) await submit(call, sourceRunId, state, 'A');
  const beforeC = await wait(call, sourceRunId, current => awaiting(current, 'C'));
  assert(awaiting(beforeC, 'C'), 'Did not reach the B checkpoint');
  assert.deepEqual(
    beforeC.trajectory.attempts.map(attempt => attempt.nodeId),
    ['prepare_baseline', 'A', 'B'],
  );
  const checkpoint = Object.values(beforeC.checkpoints).find(item => item.completedNodeId === 'B');
  assert(checkpoint?.resumable && checkpoint.sourceBundleDigest === bundle.bundleDigest);
  return checkpoint;
}

export async function fork(call, sourceRunId, checkpoint, runId, draftBundle, binding = {}) {
  await call('fork', {
    newRunId: runId,
    idempotencyKey: runId,
    runMode: 'debug',
    sourceRunId,
    checkpointId: checkpoint.checkpointId,
    draftBundle,
    ...binding,
  });
}

export async function evaluateFork(call, runId, settings, promptDigest) {
  const ready = await wait(call, runId, current => awaiting(current, 'C'));
  if (awaiting(ready, 'C')) {
    await submit(call, runId, ready, 'C', envelope => {
      assert.equal(envelope.inputs.length, 1);
      assert.equal(envelope.inputs[0].consumerPort, 'draft');
      assert.equal(envelope.inputs[0].ref.digest, sourceDigest);
      assert.equal(envelope.promptRef.digest, promptDigest);
      assert.deepEqual(envelope.payload.config.stdinInputs, ['draft']);
      assert.equal(envelope.payload.config.model, settings.model);
      assert.equal(envelope.payload.config.timeoutMs, timeoutMs);
      assert.equal(envelope.payload.codexVersion, settings.codexVersion);
      assert.deepEqual(envelope.toolPermissions, generatorPermissions(settings));
    });
  }
  const state = await wait(call, runId, () => false);
  const loop = state.trajectory.loops[0];
  assert.equal(loop?.maxIterations, 1);
  assert.equal(loop?.startedIterations, 1);
  assert(state.trajectory.attempts.filter(attempt => attempt.nodeId === 'C').length <= 1);
  const evaluation = loop.candidates.at(-1);
  const report = evaluation?.reportRef.evalReport;
  const failures = state.waitingReasons.filter(reason =>
    ['attempt_failed', 'compile_failed'].includes(reason.code),
  );
  const failed = failures.at(0);
  const failure =
    failed &&
    (await readEvents(call, runId)).findLast(
      event =>
        event.kind === 'AttemptTransitioned' &&
        event.attemptId === failed.attemptId &&
        ['failed', 'compile_failed'].includes(event.nextStatus),
    );
  return {
    runId,
    status: state.run.status,
    outcome: state.trajectory.completedOutcome ?? null,
    stopReason: loop.stopReason ?? null,
    generatorEnvelopeDigest:
      state.trajectory.attempts.find(attempt => attempt.nodeId === 'C')?.envelopeDigest ?? null,
    candidateDigest:
      evaluation?.candidateRef.digest ??
      Object.values(state.factsSummary.activations).find(activation => activation.nodeId === 'C')
        ?.producedArtifacts.candidate?.digest ??
      null,
    reportDigest: evaluation?.reportRef.digest ?? null,
    hardGatePassed: report?.hardGatePassed ?? null,
    metrics: report?.metrics ?? {},
    failureCategory: report?.failureCategory ?? failed?.code ?? null,
    failureReason: report?.summary ?? failure?.error ?? failed?.message ?? null,
    diagnosticsDigest: report?.diagnosticsRef?.digest ?? null,
  };
}

export function generatorPermissions(settings) {
  return { trustedExecution: true, codex: { sandbox: 'read-only', isolation: settings.isolation } };
}

export async function verifyCAS(call, digests) {
  for (const digest of digests.filter(Boolean)) await get(call, digest);
}
