import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EvolutionProposal } from '@adf/experiment';
import {
  type ArtifactRef,
  applyEvents,
  canonicalJson,
  computeCanonicalDigest,
  computeGraphDigest,
  type ExecStepNode,
  type GateNode,
  type KernelEvent,
  type LoopNode,
  type RunCheckpoint,
} from '@adf/kernel';
import type { ExecutionCapabilities } from '@adf/plugin-sdk';
import { type CompareResult, type InspectRunResult, RpcServer } from '@adf/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bundle, edge, graph } from '../../../fixtures/templates/kernel.js';
import {
  belongsToIteration,
  evaluatorControlMatches,
  findAttributedEvaluator,
} from '../src/evaluator-provenance.js';
import { hostPython as testPython } from '../src/execution/host-tools.js';
import { agentIsolationCapability, requireAgentIsolation } from '../src/execution/isolation.js';
import { type ControlledExperimentSpec, compareRuns, DriverService } from '../src/index.js';
import { codexPlugin, DEFAULT_CODEX_TIMEOUT_MS } from '../src/plugins/codex.js';
import { candidatePort, preLoopWorkflow, workflow } from './fixtures/compare-workflow.js';
import { numericFixtureRegistry, numericVerifier } from './fixtures/numeric-evaluator.js';
import {
  FIXTURE_ISOLATION,
  fixtureHostEnabled,
  offlineDriver,
  registerNumericVerifier,
  registerOfflineAgent,
} from './fixtures/offline-host.js';
import { bundleFor, router } from './fixtures/workflow.js';

const portable = process.env.ADF_TEST_PROFILE === 'portable';

function businessDriver(options: ConstructorParameters<typeof DriverService>[0]): DriverService {
  return new DriverService({
    ...options,
    ...(portable ? { registry: numericFixtureRegistry() } : {}),
  });
}

async function agentBusinessDriver(
  options: ConstructorParameters<typeof DriverService>[0],
): Promise<DriverService> {
  if (!fixtureHostEnabled) return businessDriver(options);
  registerNumericVerifier(numericVerifier, { alwaysPass: true });
  return offlineDriver(options, true);
}

function registerScoreAgent(executable: string, score: number) {
  registerOfflineAgent(executable, 'codex', 'codex-cli fixture', () => ({
    files: { 'candidate.cpp': String(score) },
  }));
}

let directory: string;
let driver: DriverService;
let server: RpcServer;
let sequence = 0;
const permissions = { trustedExecution: true };

async function request(method: string, params: Record<string, unknown> = {}) {
  return (await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params }))!;
}

async function call<Result>(method: string, params: Record<string, unknown> = {}) {
  const response = await request(method, params);
  if ('error' in response) {
    throw new Error(JSON.stringify(response.error));
  }
  return response.result as Result;
}

async function inspect(runId: string) {
  return call<InspectRunResult>('inspect', { runId });
}

async function put(value: string) {
  return (await driver.blobs.putBytes(Buffer.from(value))).digest;
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-2c-'));
  for (const name of ['codex', 'codex-writer', 'codex-debug', 'codex-empty']) {
    writeFileSync(join(directory, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  driver = businessDriver({
    dataDir: directory,
    trustedCodexExecutables: ['codex', 'codex-writer', 'codex-debug', 'codex-empty'].map(name =>
      join(directory, name),
    ),
    policy: (facts, nodeId) => ({
      permissionPolicy:
        facts.runId === 'policy-proposal' && nodeId === 'G'
          ? { ...permissions, network: true }
          : permissions,
    }),
  });
  server = new RpcServer(driver);
  expect(
    await request('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'stage2c', version: '1', language: 'typescript' },
    }),
  ).toMatchObject({ result: { capabilities: { controlledCompare: true, productionFork: false } } });
});

afterEach(async () => {
  await driver.waitForIdle();
  driver.close();
  rmSync(directory, { recursive: true, force: true });
});

async function start(
  runId: string,
  workflow: ReturnType<typeof bundle>,
  runMode = 'production',
  entryArtifacts: Record<string, ArtifactRef> = {},
) {
  await call('run', {
    runId,
    runMode,
    idempotencyKey: runId,
    bundle: workflow,
    parameters: { route: { score: 12 } },
    entryArtifacts,
  });
}

async function evaluatorManifest(
  verifiedBaselines?: readonly {
    candidateDigest: string;
    generatorEnvelopeDigest: string;
    source: string;
  }[],
) {
  const verifierDigest = await put(numericVerifier);
  const testSetDigest = await put('[]');
  const referenceOutputDigest = await put('[]');
  return put(
    canonicalJson({
      verifierDigest,
      testSetDigest,
      referenceOutputDigest,
      toolchain: { version: 'offline', verifierExecutable: testPython() },
      compilerArgs: [],
      metric: 'score',
      direction: 'maximize',
      aggregation: 'single',
      ...(verifiedBaselines === undefined ? {} : { verifiedBaselines }),
    }),
  );
}

async function frozenSpec(
  checkpoint: RunCheckpoint,
  manifest: string,
  policy: ControlledExperimentSpec['reportSelectionPolicy'] = 'final_incumbent_fresh_only',
) {
  const spec: ControlledExperimentSpec = {
    experimentId: 'compare',
    sourceRunId: 'source',
    sourceCheckpointId: checkpoint.checkpointId,
    sourceEventSeq: checkpoint.sourceEventSeq,
    sourceBundleDigest: checkpoint.sourceBundleDigest,
    targetLoopPath: [],
    targetLoopNodeId: 'search',
    evalSpecManifestDigest: manifest,
    permissionPolicyDigest: computeCanonicalDigest(permissions),
    reportSelectionPolicy: policy,
    evalGateSpec: {
      gateId: 'score',
      evalSpecDigest: manifest,
      objectiveMetric: 'score',
      direction: 'maximize',
      minImprovement: 2,
    },
  };
  return { spec, digest: await put(canonicalJson(spec)) };
}

async function submit(runId: string, wait = true) {
  const state = await inspect(runId);
  const activation = state.waitingReasons.find(reason => reason.code === 'awaiting_submit');
  if (!activation || !('activationId' in activation)) {
    throw new Error('No explicit activation');
  }
  const preview = await call<{ envelopeDigest: string }>('preview', {
    mode: 'activation',
    runId,
    targetActivationId: activation.activationId,
  });
  await call('submit', {
    runId,
    actorId: 'test',
    idempotencyKey: `submit-${sequence}`,
    targetActivationId: activation.activationId,
    expectedEnvelopeDigest: preview.envelopeDigest,
  });
  if (wait) await driver.waitForIdle();
}

async function fork(
  runId: string,
  checkpoint: RunCheckpoint,
  draftBundle: ReturnType<typeof bundle>,
  experimentSpecDigest: string,
  proposalId?: string,
) {
  await call('fork', {
    newRunId: runId,
    sourceRunId: 'source',
    checkpointId: checkpoint.checkpointId,
    draftBundle,
    experimentSpecDigest,
    ...(proposalId === undefined ? {} : { proposalId }),
    idempotencyKey: runId,
  });
}

async function compare(
  experimentSpecDigest: string,
  baselineRunId: string,
  proposedRunId: string,
  extra = {},
) {
  return call<CompareResult>('compare', {
    experimentSpecDigest,
    baselineRunId,
    proposedRunId,
    ...extra,
  });
}

it('freezes both fork bindings and scores only the terminal incumbents', async () => {
  const manifest = await evaluatorManifest();
  await start('source', workflow(manifest, 10));
  const source = await inspect('source');
  const checkpoint = Object.values(source.checkpoints).find(
    item => item.completedNodeId === 'pre',
  )!;
  const { spec, digest } = await frozenSpec(checkpoint, manifest);
  const invalidDigest = await put(
    canonicalJson({
      ...spec,
      evalGateSpec: { ...spec.evalGateSpec, minImprovement: -1 },
    }),
  );
  expect(
    await request('fork', {
      newRunId: 'invalid-threshold',
      sourceRunId: 'source',
      checkpointId: checkpoint.checkpointId,
      draftBundle: workflow(manifest, 10),
      experimentSpecDigest: invalidDigest,
      idempotencyKey: 'invalid-threshold',
    }),
  ).toMatchObject({ error: { data: { code: 'validation_failed' } } });
  for (const [runId, score] of [
    ['baseline', 10],
    ['better', 13],
    ['worse', 11],
  ] as const) {
    await fork(runId, checkpoint, workflow(manifest, score), digest);
    await submit(runId);
    await submit(runId);
  }
  const accepted = await compare(digest, 'baseline', 'better');
  expect(accepted).toMatchObject({
    comparable: true,
    verdict: { decision: 'accept', reasonCode: 'improved' },
  });
  expect(accepted.reasons).toStrictEqual([]);
  expect(Object.keys(accepted.controlEvidence)).toHaveLength(8);
  expect(await compare(digest, 'baseline', 'worse')).toMatchObject({
    comparable: true,
    verdict: { decision: 'reject', reasonCode: 'insufficient_improvement' },
  });
  for (const evalGateSpec of [
    { ...spec.evalGateSpec, minImprovement: 0 },
    { ...spec.evalGateSpec, direction: 'minimize' },
  ]) {
    const mismatch = await compare(digest, 'baseline', 'better', { evalGateSpec });
    expect(mismatch.reasons).toStrictEqual(['experiment_binding_mismatch']);
    expect(mismatch.verdict).toBeUndefined();
  }
  expect(await inspect('source')).toStrictEqual(source);
  await assertComparisonTampering(spec, digest);
  const db = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    expect(
      db.prepare('SELECT experiment_spec_digest FROM runs WHERE run_id = ?').get('better')
        ?.experiment_spec_digest,
    ).toBe(digest);
    expect(
      db
        .prepare('SELECT object_ref FROM pins WHERE owner_id = ? AND object_ref = ?')
        .get('better', digest)?.object_ref,
    ).toBe(digest);
  } finally {
    db.close();
  }
}, 30000);

it('rejects an inherited final incumbent with fresh-only selection and preserves it when allowed', async () => {
  const manifest = await evaluatorManifest();
  const original = workflow(manifest, 10);
  await start('source', original);
  await submit('source');
  const source = await inspect('source');
  const oldFrame = source.trajectory.loops[0]!.iterations[0]!.frameInstanceId;
  expect(
    await request('abort_iteration', {
      runId: 'source',
      actorId: 'test',
      idempotencyKey: 'stale-abort',
      expectedIterationFrameId: oldFrame,
    }),
  ).toMatchObject({
    error: { data: { code: 'stale_conflict', kernelCode: 'stale_iteration' } },
  });
  const checkpoint = Object.values(source.checkpoints)
    .filter(item => item.completedNodeId === 'pre')
    .at(-1)!;
  for (const policy of ['final_incumbent_fresh_only', 'final_incumbent_allow_inherited'] as const) {
    const { digest } = await frozenSpec(checkpoint, manifest, policy);
    const left = `${policy}-left`;
    const right = `${policy}-right`;
    await fork(left, checkpoint, original, digest);
    await fork(right, checkpoint, original, digest);
    await submit(left);
    await submit(right);
    const result = await compare(digest, left, right);
    expect(result.baselineSelection).toMatchObject({
      inherited: true,
      recordedSourceRunId: 'source',
    });
    expect(result.comparable).toBe(policy === 'final_incumbent_allow_inherited');
    expect(result.reasons).toStrictEqual(
      policy === 'final_incumbent_fresh_only' ? ['report_selection_mismatch'] : [],
    );
  }
  await expect(
    fork(
      'bad-prefix',
      checkpoint,
      workflow(manifest, 99),
      (await frozenSpec(checkpoint, manifest)).digest,
    ),
  ).rejects.toThrow('fork_prefix_incompatible');
  expect(await inspect('source')).toStrictEqual(source);
}, 30000);

it('freezes Codex version from a fake executable and collects the final message and file', async () => {
  const fake = join(directory, 'codex');
  writeFileSync(
    fake,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
test "$1" = "exec" || exit 2
test "$2" = "--skip-git-repo-check" || exit 3
test "$3" = "--ephemeral" || exit 4
test "$4" = "--ignore-user-config" || exit 5
test "$5" = "--ignore-rules" || exit 6
test "$6" = "-s" || exit 7
test "$7" = "workspace-write" || exit 8
test "$8" = "-C" || exit 9
test "\${10}" = "-o" || exit 10
test -z "$CODEX_HOME" || exit 11
printf 'candidate' > candidate.cpp
printf 'message' > codex-last-message.txt
`,
    { mode: 0o700 },
  );
  const node: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'codex', version: 1 },
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate: candidatePort, message: { kind: 'text' } },
    outcomes: ['ok'],
    config: {
      executable: fake,
      instructions: 'Create candidate.cpp',
      outputSpecs: {
        candidate: { kind: 'file', relativePath: 'candidate.cpp' },
        message: { kind: 'text', fromLastMessage: true },
      },
      successOutcome: 'ok',
    },
  };
  const workflow = bundle(
    graph('codex', { run: node }, [edge('run', 'ok', 'done', true)], {
      done: { outputs: { candidate: candidatePort, message: { kind: 'text' } } },
    }),
  );
  await start('codex', workflow);
  await submit('codex');
  const state = await inspect('codex');
  expect(state.run.status).toBe('completed');
  const ref = state.outputs?.candidate as ArtifactRef;
  expect(ref.meta).toStrictEqual({ codexVersion: 'codex-cli 0.174.0' });
  expect(driver.blobs.read(ref.digest).toString()).toBe('candidate');
  expect(driver.blobs.read(state.outputs!.message!.digest).toString()).toBe('message');
  const recorded = await call('preview', {
    mode: 'recorded',
    runId: 'codex',
    attemptId: state.trajectory.attempts[0]!.attemptId,
  });
  expect(recorded).toMatchObject({
    envelope: { lateBoundNotes: ['codexVersion: codex-cli 0.174.0'] },
  });
  await expect(start('debug-codex', workflow, 'debug')).rejects.toThrow('debug_isolation_refused');
});

it('replays events and preserves gate idempotency with stale conflict codes', async () => {
  const gate: GateNode = { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] };
  await start('gates', bundleFor({ gate }));
  const state = await inspect('gates');
  const open = state.openGates[0]!;
  const params = {
    runId: 'gates',
    idempotencyKey: 'gate1',
    decisionId: 'decision1',
    gateInstanceId: open.gateInstanceId,
    bindingDigest: open.bindingDigest,
    actorId: 'test',
    outcome: 'pass',
  };
  const first = await call('decide_gate', params);
  expect(await call('decide_gate', params)).toStrictEqual(first);
  expect(
    await request('decide_gate', { ...params, idempotencyKey: 'gate2', decisionId: 'decision2' }),
  ).toMatchObject({ error: { data: { code: 'stale_conflict', kernelCode: 'stale_gate' } } });
  const page = await call<{ events: { eventSeq: number }[]; nextCursor: number }>('events', {
    runId: 'gates',
    afterEventSeq: state.headEventSeq,
  });
  expect(page.events.every(event => event.eventSeq > state.headEventSeq)).toBe(true);
  expect(page.nextCursor).toBe((await inspect('gates')).headEventSeq);
});

function snapshot(runId: string) {
  const db = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    const events = db
      .prepare('SELECT payload_json FROM events WHERE run_id = ? ORDER BY event_seq')
      .all(runId)
      .map(row => JSON.parse(String(row.payload_json)) as KernelEvent);
    return { events, facts: applyEvents(null, events) };
  } finally {
    db.close();
  }
}

async function assertComparisonTampering(spec: ControlledExperimentSpec, digest: string) {
  const left = snapshot('baseline');
  const right = snapshot('better');
  const source = snapshot('source');
  // Reuse the actual persisted portable/isolated fixture artifacts and evaluator Attempt.
  // Altered copies below never enter the Driver or acquire a successful receipt.
  const scored = Object.values(right.facts.loopActivations)[0]!;
  const winner = scored.candidates[scored.incumbentIndex!]!;
  const expectedFrame = winner.iterationFrameId!;
  const reportBytes = driver.blobs.read(winner.reportRef.digest).toString('utf8');
  const inSameIteration = (frame: string) => belongsToIteration(right.facts, frame, expectedFrame);
  const attributed = findAttributedEvaluator(
    right.facts,
    winner.candidateRef,
    winner.reportRef,
    reportBytes,
    inSameIteration,
  );
  expect(attributed?.id).toBe(winner.reportRef.producerAttemptId);
  expect(
    evaluatorControlMatches(
      attributed?.compiledContext,
      spec.evalSpecManifestDigest,
      spec.permissionPolicyDigest,
    ),
  ).toBe(true);
  const otherFrame = scored.iterations.find(
    item => item.frameInstanceId !== expectedFrame,
  )?.frameInstanceId;
  expect(otherFrame).toBeDefined();
  expect(
    findAttributedEvaluator(
      right.facts,
      winner.candidateRef,
      winner.reportRef,
      reportBytes,
      frame => belongsToIteration(right.facts, frame, otherFrame!),
    ),
  ).toBeUndefined();
  expect(
    findAttributedEvaluator(
      right.facts,
      winner.candidateRef,
      winner.reportRef,
      '{}',
      inSameIteration,
    ),
  ).toBeUndefined();
  expect(
    findAttributedEvaluator(
      right.facts,
      { ...winner.candidateRef, id: 'changed-binding' },
      winner.reportRef,
      reportBytes,
      inSameIteration,
    ),
  ).toBeUndefined();
  expect(
    findAttributedEvaluator(
      right.facts,
      winner.candidateRef,
      { ...winner.reportRef, producerAttemptId: null },
      reportBytes,
      inSameIteration,
    ),
  ).toBeUndefined();
  expect(
    findAttributedEvaluator(
      right.facts,
      winner.candidateRef,
      { ...winner.reportRef, digest: 'changed-report' },
      reportBytes,
      inSameIteration,
    ),
  ).toBeUndefined();
  expect(
    evaluatorControlMatches(
      attributed?.compiledContext,
      'different-manifest',
      spec.permissionPolicyDigest,
    ),
  ).toBe(false);
  expect(
    evaluatorControlMatches(
      attributed?.compiledContext,
      spec.evalSpecManifestDigest,
      'different-permission-policy',
    ),
  ).toBe(false);
  const params = {
    experimentSpecDigest: digest,
    baselineRunId: 'baseline',
    proposedRunId: 'better',
  };
  const initial = right.events[0]!;
  if (initial.kind !== 'RunInitialized' || !initial.forkRestored) {
    throw new Error('Missing fork snapshot');
  }
  const loop = Object.values(initial.forkRestored.loopActivations)[0]!;
  const startBudget = {
    ...initial,
    forkRestored: {
      ...initial.forkRestored,
      loopActivations: {
        ...initial.forkRestored.loopActivations,
        [loop.loopActivationId]: { ...loop, startedIterations: loop.startedIterations + 1 },
      },
    },
  };
  const mismatchedBudget = { ...right, events: [startBudget, ...right.events.slice(1)] };
  const changedOrigin = {
    ...right,
    facts: {
      ...right.facts,
      baseline: {
        ...right.facts.baseline,
        forkOrigin: {
          ...right.facts.baseline.forkOrigin!,
          sourceCheckpointId: 'alternate-checkpoint',
        },
      },
    },
  };
  for (const [modified, reason] of [
    [mismatchedBudget, 'loop_budget_mismatch'],
    [changedOrigin, 'fork_origin_mismatch'],
  ] as const) {
    const result = compareRuns(
      params,
      driver.blobs,
      id => (id === 'source' ? source : id === 'baseline' ? left : modified),
      () => digest,
    );
    expect(result.reasons).toStrictEqual([reason]);
    expect(result.verdict).toBeUndefined();
  }
  const differentGate = {
    ...spec,
    evalGateSpec: { ...spec.evalGateSpec, evalSpecDigest: await put('different-eval-spec') },
  };
  const differentDigest = await put(canonicalJson(differentGate));
  const result = compareRuns(
    { ...params, experimentSpecDigest: differentDigest },
    driver.blobs,
    id => (id === 'source' ? source : id === 'baseline' ? left : right),
    () => differentDigest,
  );
  expect(result.reasons).toStrictEqual(['eval_spec_digest_mismatch']);
  expect(result.verdict).toBeUndefined();
}

function fakeCodexWorkflow(executable: string) {
  const node: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'codex', version: 1 },
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate: candidatePort },
    outcomes: ['ok'],
    config: {
      executable,
      instructions: 'offline test',
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate.cpp' } },
      successOutcome: 'ok',
    },
  };
  return bundle(
    graph('fake-codex', { generate: node }, [edge('generate', 'ok', 'done', true)], {
      done: { outputs: { candidate: candidatePort } },
    }),
  );
}

function executionRow(runId: string) {
  const db = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    return db
      .prepare('SELECT phase, workspace_path, stop_fence FROM executions WHERE run_id = ?')
      .get(runId);
  } finally {
    db.close();
  }
}

it('uses the supervised process group to stop all fake Codex writers', async () => {
  const fake = join(directory, 'codex-writer');
  writeFileSync(
    fake,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
(while true; do printf x >> writes; sleep 0.02; done) &
wait
`,
    { mode: 0o700 },
  );
  await start('writer', fakeCodexWorkflow(fake));
  await submit('writer', false);
  const deadline = performance.now() + 5000;
  let path = '';
  while (performance.now() < deadline) {
    const row = executionRow('writer');
    path = join(String(row?.workspace_path), 'writes');
    if (row?.phase === 'launched' && existsSync(path)) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  expect(existsSync(path)).toBe(true);
  await call('cancel', { runId: 'writer', actorId: 'test', idempotencyKey: 'cancel-writer' });
  await driver.waitForIdle();
  expect(executionRow('writer')).toMatchObject({ phase: 'stopped', stop_fence: 1 });
  const bytes = readFileSync(path);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(readFileSync(path)).toStrictEqual(bytes);
}, 15000);

it('synthetic host returns registered agent data without launching the executable or claiming OS capability', async () => {
  const realCapability = agentIsolationCapability();
  const executable = join(directory, 'codex-never-launch');
  const marker = join(directory, 'external-process-started');
  writeFileSync(executable, `#!/bin/sh\nprintf ran > "${marker}"\nexit 99\n`, { mode: 0o700 });
  registerScoreAgent(executable, 10);
  driver.close();
  driver = await offlineDriver(
    {
      dataDir: directory,
      debugCredentials: { OPENAI_API_KEY: 'fixture' },
      trustedCodexExecutables: [executable],
      policy: () => ({ permissionPolicy: permissions }),
    },
    true,
  );
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'fixture-no-launch', version: '1', language: 'typescript' },
  });
  await start('fixture-no-launch', fakeCodexWorkflow(executable), 'debug');
  const pending = await inspect('fixture-no-launch');
  const activation = pending.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
  if (!('activationId' in activation)) throw new Error('Missing fixture activation');
  const preview = await call<{ envelope: { toolPermissions: unknown } }>('preview', {
    mode: 'activation',
    runId: 'fixture-no-launch',
    targetActivationId: activation.activationId,
  });
  expect(preview.envelope.toolPermissions).toMatchObject({
    codex: { isolation: FIXTURE_ISOLATION },
  });
  await submit('fixture-no-launch');
  expect((await inspect('fixture-no-launch')).run.status).toBe('completed');
  expect(existsSync(marker)).toBe(false);
  expect(agentIsolationCapability()).toEqual(realCapability);
  if (!realCapability.available) {
    // The unmapped production Driver must still fail closed after the fixture.
    driver.close();
    driver = businessDriver({
      dataDir: directory,
      debugCredentials: { OPENAI_API_KEY: 'fixture' },
      trustedCodexExecutables: [executable],
      policy: () => ({ permissionPolicy: permissions }),
    });
    server = new RpcServer(driver);
    await call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'real-host-refusal', version: '1', language: 'typescript' },
    });
    await expect(
      start('real-host-refusal', fakeCodexWorkflow(executable), 'debug'),
    ).rejects.toThrow('debug_isolation_refused');
    expect(existsSync(marker)).toBe(false);
  }
});

it('[os-agent] injects only explicit Debug Codex credentials inside the actual filesystem boundary', async () => {
  const auth = join(directory, 'debug-auth');
  mkdirSync(auth);
  writeFileSync(join(auth, 'auth.json'), 'debug-fixture');
  const secret = join(directory, 'host-secret');
  writeFileSync(secret, 'synthetic-host-secret');
  const fake = join(directory, 'codex-debug');
  writeFileSync(
    fake,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
test -z "$OPENAI_API_KEY" || exit 1
test "$CODEX_HOME" != "${auth}" || exit 2
test "$(cat "$CODEX_HOME/auth.json")" = "debug-fixture" || exit 3
if cat "${secret}" >/dev/null 2>&1; then exit 4; fi
if touch "${directory}/forbidden" 2>/dev/null; then exit 5; fi
managed="$PWD"
case "$PWD" in */.adf-agent-work) managed="$(dirname "$PWD")";; esac
if cat "$managed/.adf-supervisor.lock" 2>/dev/null; then exit 6; fi
if (printf changed > "$managed/.adf-supervisor-proof.json") 2>/dev/null; then exit 7; fi
printf isolated > candidate.cpp
`,
    { mode: 0o700 },
  );
  const writer = join(directory, 'codex-debug-writer');
  writeFileSync(
    writer,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
(while true; do printf x >> writes; sleep 0.02; done) &
wait
`,
    { mode: 0o700 },
  );
  driver.close();
  driver = businessDriver({
    dataDir: directory,
    debugCredentials: { CODEX_HOME: auth },
    trustedCodexExecutables: [fake, writer],
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'debug-test', version: '1', language: 'typescript' },
  });
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'synthetic-production-key';
  try {
    await start('isolated', fakeCodexWorkflow(fake), 'debug');
    await submit('isolated');
    const state = await inspect('isolated');
    expect(state.run.status).toBe('completed');
    expect(driver.blobs.read(state.outputs!.candidate!.digest).toString()).toBe('isolated');
    expect(existsSync(join(directory, 'forbidden'))).toBe(false);
    const isolatedBackend = requireAgentIsolation();
    const root = String(executionRow('isolated')?.workspace_path);
    const work = isolatedBackend === 'bubblewrap' ? join(root, '.adf-agent-work') : root;
    expect(existsSync(join(work, '.adf-codex-home'))).toBe(false);
    expect(readFileSync(join(auth, 'auth.json'), 'utf8')).toBe('debug-fixture');

    // A supervised Debug process must not outlive its verified stop proof.
    await start('isolated-writer', fakeCodexWorkflow(writer), 'debug');
    await submit('isolated-writer', false);
    const deadline = performance.now() + 5000;
    let writes = '';
    while (performance.now() < deadline) {
      const row = executionRow('isolated-writer');
      if (row?.workspace_path) {
        const root = String(row.workspace_path);
        const work = isolatedBackend === 'bubblewrap' ? join(root, '.adf-agent-work') : root;
        writes = join(work, 'writes');
        if (row.phase === 'launched' && existsSync(writes)) break;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(existsSync(writes)).toBe(true);
    await call('cancel', {
      runId: 'isolated-writer',
      actorId: 'test',
      idempotencyKey: 'cancel-writer',
    });
    await driver.waitForIdle();
    expect(executionRow('isolated-writer')).toMatchObject({ phase: 'stopped', stop_fence: 1 });
    const bytes = readFileSync(writes);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(readFileSync(writes)).toEqual(bytes);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
}, 25000);

it.each([true, false])(
  'checks separate generator and evaluator permission digests (drift=%s)',
  async drift => {
    const manifest = await evaluatorManifest();
    const generatorPermissions = { ...permissions, network: false };
    driver.close();
    driver = businessDriver({
      dataDir: directory,
      policy: (facts, nodeId) => ({
        permissionPolicy:
          nodeId === 'G'
            ? { ...generatorPermissions, network: drift && facts.runId === 'right' }
            : nodeId === 'pre'
              ? generatorPermissions
              : permissions,
      }),
    });
    server = new RpcServer(driver);
    await call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'separate-permissions', version: '1', language: 'typescript' },
    });
    const original = workflow(manifest, 10, 1);
    await start('source', original);
    const checkpoint = Object.values((await inspect('source')).checkpoints).find(
      item => item.completedNodeId === 'pre',
    )!;
    const { spec } = await frozenSpec(checkpoint, manifest);
    const digest = await put(
      canonicalJson({
        ...spec,
        generatorPermissionPolicyDigest: computeCanonicalDigest(generatorPermissions),
      }),
    );
    await fork('left', checkpoint, original, digest);
    await fork('right', checkpoint, workflow(manifest, 13, 1), digest);
    await submit('left');
    await submit('right');
    const result = await compare(digest, 'left', 'right');
    expect(result.comparable).toBe(!drift);
    if (drift) {
      expect(result.reasons).toContain('eval_manifest_or_policy_mismatch');
      expect(result.verdict).toBeUndefined();
    } else {
      expect(result.verdict).toMatchObject({ decision: 'accept' });
    }
  },
);

it('rejects Codex sandbox drift between otherwise comparable Debug forks', async () => {
  const manifest = await evaluatorManifest();
  const executable = join(directory, 'codex-debug');
  writeFileSync(
    executable,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi\nprintf 10 > candidate.cpp\n',
    { mode: 0o700 },
  );
  registerScoreAgent(executable, 10);
  driver.close();
  driver = await agentBusinessDriver({
    dataDir: directory,
    debugCredentials: { OPENAI_API_KEY: 'offline-fixture' },
    trustedCodexExecutables: [executable],
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'codex-sandbox-drift', version: '1', language: 'typescript' },
  });
  const original = preLoopWorkflow(manifest, 10);
  const root = original.graphs[original.entry]!;
  const search = root.nodes.search as LoopNode;
  const body = original.graphs[search.bodyGraphDigest]!;
  const generator = fakeNode(executable);
  const withSandbox = (sandbox: 'read-only' | 'workspace-write') => {
    const changedBody = {
      ...body,
      nodes: { ...body.nodes, G: { ...generator, config: { ...generator.config, sandbox } } },
    };
    return bundle(
      {
        ...root,
        nodes: {
          ...root.nodes,
          search: { ...search, bodyGraphDigest: computeGraphDigest(changedBody) },
        },
      },
      changedBody,
    );
  };
  const baseline = withSandbox('read-only');
  await start('source', baseline, 'debug');
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'prepare_baseline',
  )!;
  const { spec } = await frozenSpec(checkpoint, manifest);
  const experimentDigest = await put(
    canonicalJson({
      ...spec,
      generatorPermissionPolicyDigest: computeCanonicalDigest({
        ...permissions,
        codex: {
          sandbox: 'read-only',
          isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
        },
      }),
    }),
  );
  await fork('left', checkpoint, baseline, experimentDigest);
  await fork('same', checkpoint, baseline, experimentDigest);
  await fork('right', checkpoint, withSandbox('workspace-write'), experimentDigest);
  for (const runId of ['left', 'same', 'right']) {
    await submit(runId);
    expect((await inspect(runId)).run.status).toBe('completed');
  }
  expect((await compare(experimentDigest, 'left', 'same')).comparable).toBe(true);
  const result = await compare(experimentDigest, 'left', 'right');
  expect(result.comparable).toBe(false);
  expect(result.reasons).toContain('eval_manifest_or_policy_mismatch');
  expect(result.verdict).toBeUndefined();
});

it('rejects generator permission drift even with identical evaluator permissions', async () => {
  const manifest = await evaluatorManifest();
  await start('source', workflow(manifest, 10, 1));
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'pre',
  )!;
  const { digest } = await frozenSpec(checkpoint, manifest);
  await fork('policy-baseline', checkpoint, workflow(manifest, 10, 1), digest);
  await fork('policy-proposal', checkpoint, workflow(manifest, 13, 1), digest);
  await submit('policy-baseline');
  await submit('policy-proposal');
  const result = await compare(digest, 'policy-baseline', 'policy-proposal');
  expect(result.comparable).toBe(false);
  expect(result.reasons).toContain('eval_manifest_or_policy_mismatch');
  expect(result.verdict).toBeUndefined();
});

function fakeNode(executable: string): ExecStepNode {
  const workflow = fakeCodexWorkflow(executable);
  return workflow.graphs[workflow.entry]!.nodes.generate as ExecStepNode;
}

it('[os-agent] delivers the bound Codex input through supervised stdin', async () => {
  const executable = join(directory, 'codex-debug');
  const source = 'int only_from_bound_stdin() { return 42; }';
  writeFileSync(
    executable,
    `#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
test ! -e draft
case "$*" in *only_from_bound_stdin*) exit 1 ;; esac
case "$*" in *" -s read-only "*) ;; *) exit 2 ;; esac
for argument do last_argument="$argument"; done
test "$last_argument" = "-"
test "$(cat)" = 'offline test

Input draft: supplied inline below. Use these contents directly.

Output candidate: candidate.cpp

[Input draft contents]
${source}
[End of input draft]'
printf stdin-verified > candidate.cpp
`,
    { mode: 0o700 },
  );
  driver.close();
  driver = businessDriver({
    dataDir: directory,
    debugCredentials: { OPENAI_API_KEY: 'fixture' },
    trustedCodexExecutables: [executable],
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'stdin-test', version: '1', language: 'typescript' },
  });
  const base = fakeNode(executable);
  const node: ExecStepNode = {
    ...base,
    inputs: { draft: { ...candidatePort, required: true } },
    config: { ...base.config, sandbox: 'read-only', stdinInputs: ['draft'] },
  };
  const workflow = bundle(
    graph(
      'codex-stdin',
      { generate: node },
      [edge('generate', 'ok', 'done', true)],
      { done: { outputs: { candidate: candidatePort } } },
      { draft: { ...candidatePort, required: true } },
    ),
  );
  await start('codex-stdin', workflow, 'debug', {
    draft: {
      id: 'draft',
      version: 1,
      kind: 'file',
      digest: await put(source),
      producerAttemptId: null,
      parents: [],
    },
  });
  await submit('codex-stdin');
  const state = await inspect('codex-stdin');
  expect(state.run.status).toBe('completed');
  expect(driver.blobs.read(state.outputs!.candidate!.digest).toString()).toBe('stdin-verified');
});

it('rejects Codex stdin ports that are unknown, repeated or also mapped to a file', () => {
  const base = fakeNode(join(directory, 'codex'));
  for (const config of [
    { stdinInputs: ['missing'] },
    { stdinInputs: ['draft', 'draft'] },
    { stdinInputs: ['draft'], inputFiles: { draft: 'draft' } },
  ]) {
    const node = {
      ...base,
      inputs: { draft: { ...candidatePort, required: true } },
      config: { ...base.config, ...config },
    };
    expect(codexPlugin.validateConfig(node.config, { node })).toMatchObject([
      { code: 'invalid_codex_config' },
    ]);
  }
});

const stdinInstructions = 'Review the draft.';
const stdinByteLimit = 65_536;
function stdinPromptWithDraft(text: string): string {
  return `${stdinInstructions}\n\n[Input draft contents]\n${text}\n[End of input draft]`;
}
const exactStdinText = `é${'x'.repeat(stdinByteLimit - Buffer.byteLength(stdinPromptWithDraft('é')))}`;

it.each([
  { name: 'accepts a complete 65,536-byte prompt', blobs: [Buffer.from(exactStdinText)] },
  {
    name: 'rejects one oversized input',
    blobs: [Buffer.alloc(stdinByteLimit + 1, 'x')],
    error: 'blob_size_exceeded',
  },
  {
    name: 'rejects a complete prompt one byte over the limit',
    blobs: [Buffer.from(`${exactStdinText}x`)],
    error: 'blob_size_exceeded',
  },
  {
    name: 'rejects inputs exceeding the limit in aggregate',
    blobs: [Buffer.alloc(32_768, 'x'), Buffer.alloc(32_769, 'y')],
    error: 'blob_size_exceeded',
  },
  {
    name: 'rejects invalid UTF-8',
    blobs: [Buffer.from([0xc3, 0x28])],
    error: TypeError,
  },
])('Codex stdinInputs $name', async ({ blobs, error }) => {
  const node = fakeNode(join(directory, 'codex'));
  const ports = ['draft', 'context'].slice(0, blobs.length);
  const inputs = await Promise.all(
    ports.map(async (port, index) => ({
      consumerPort: port,
      ref: {
        id: port,
        version: 1,
        kind: 'file' as const,
        digest: (await driver.blobs.putBytes(blobs[index]!)).digest,
        producerAttemptId: null,
        parents: [],
      },
    })),
  );
  const envelope = {
    plugin: node.runner,
    inputs,
    instructions: stdinInstructions,
    payload: {
      config: { ...node.config, stdinInputs: ports, outputSpecs: {} },
      executable: node.config.executable,
    },
    envelopeDigest: 'test',
  };
  const runManagedProcess = vi.fn<ExecutionCapabilities['runManagedProcess']>(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    durationMs: 1,
    stdoutPreview: '',
    stderrPreview: '',
  }));
  const capabilities: Pick<
    ExecutionCapabilities,
    'workspaceDir' | 'readBlobBytes' | 'runManagedProcess'
  > = {
    workspaceDir: directory,
    readBlobBytes: async (digest, maxBytes) => driver.blobs.read(digest, maxBytes),
    runManagedProcess,
  };
  const execution = codexPlugin.execute(envelope, capabilities as ExecutionCapabilities);
  if (error !== undefined) {
    await expect(execution).rejects.toThrow(error);
    expect(runManagedProcess).not.toHaveBeenCalled();
    return;
  }
  await expect(execution).resolves.toStrictEqual({
    status: 'succeeded',
    outcome: 'ok',
    outputs: {},
  });
  expect(runManagedProcess).toHaveBeenCalledTimes(1);
  const stdin = runManagedProcess.mock.calls[0]?.[0].stdin;
  expect(stdin).toBe(stdinPromptWithDraft(exactStdinText));
  expect(Buffer.byteLength(stdin!)).toBe(stdinByteLimit);
});

it('rejects auto and implicit Codex activation modes', () => {
  const node = fakeNode(join(directory, 'codex'));
  const { activationMode: _mode, ...implicit } = node;
  for (const changed of [{ ...node, activationMode: 'auto' as const }, implicit]) {
    expect(codexPlugin.validateConfig(changed.config, { node: changed })).toMatchObject([
      { code: 'invalid_codex_config' },
    ]);
  }
});

it('rejects normalized Codex input/output and reserved path collisions', () => {
  const node = fakeNode(join(directory, 'codex'));
  for (const path of [
    './candidate.cpp',
    'dir/../candidate.cpp',
    './codex-last-message.txt',
    './C:/candidate.cpp',
    'dir/.adf-hidden',
  ]) {
    const changed = {
      ...node,
      inputs: { candidate: { ...candidatePort, required: true } },
      config: { ...node.config, inputFiles: { candidate: path } },
    };
    expect(codexPlugin.validateConfig(changed.config, { node: changed })).toMatchObject([
      { code: 'invalid_codex_config' },
    ]);
  }
});

it('refuses unconfirmed Codex submit without launching', async () => {
  await start('unconfirmed', fakeCodexWorkflow(join(directory, 'codex')));
  const state = await inspect('unconfirmed');
  const activation = state.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
  if (!('activationId' in activation)) throw new Error('Missing activation');
  for (const expectedEnvelopeDigest of [undefined, '', 42]) {
    expect(
      await request('submit', {
        runId: 'unconfirmed',
        actorId: 'test',
        idempotencyKey: 'unconfirmed-submit',
        targetActivationId: activation.activationId,
        expectedEnvelopeDigest,
      }),
    ).toMatchObject({
      error: {
        code: -32602,
        message: 'Codex submission requires confirmed expectedEnvelopeDigest',
        data: { code: 'invalid_params' },
      },
    });
  }
  expect(await inspect('unconfirmed')).toStrictEqual(state);
  expect(executionRow('unconfirmed')).toBeUndefined();
});

it('rejects an exit-zero Codex without declared output', async () => {
  const fake = join(directory, 'codex-empty');
  writeFileSync(
    fake,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; fi\nexit 0\n',
  );
  await start('empty', fakeCodexWorkflow(fake));
  await submit('empty');
  expect((await inspect('empty')).trajectory.attempts[0]?.status).toBe('failed');
});

it('rejects empty final-message output even after successful process exit', async () => {
  const node = fakeNode(join(directory, 'codex'));
  const envelope = {
    plugin: node.runner,
    inputs: [],
    envelopeDigest: 'test',
    payload: {
      config: {
        ...node.config,
        outputSpecs: { candidate: { kind: 'file', fromLastMessage: true } },
      },
    },
  };
  const capabilities = {
    putBlobFromWorkspace: vi.fn(async () => ({ digest: 'empty', byteLength: 0 })),
  } as unknown as ExecutionCapabilities;
  expect(
    await codexPlugin.collectResult!(
      envelope,
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 1,
        stdoutPreview: '',
        stderrPreview: '',
      },
      capabilities,
    ),
  ).toMatchObject({
    status: 'failed',
    error: 'Error: Empty Codex final message',
  });
});

it('refuses a preexisting output without invoking Codex', async () => {
  const node = fakeNode(join(directory, 'codex'));
  writeFileSync(join(directory, 'candidate.cpp'), 'old');
  const envelope = {
    plugin: node.runner,
    inputs: [],
    envelopeDigest: 'test',
    payload: { config: node.config, executable: node.config.executable },
  };
  const runManagedProcess = vi.fn();
  const capabilities = {
    workspaceDir: directory,
    runManagedProcess,
  } as unknown as ExecutionCapabilities;
  expect(await codexPlugin.execute(envelope, capabilities)).toStrictEqual({
    status: 'failed',
    error: 'codex_output_already_exists',
  });
  expect(runManagedProcess).not.toHaveBeenCalled();
});

it('refuses untrusted Codex preview in production and debug without invoking it', async () => {
  const fake = join(directory, 'untrusted');
  const sentinel = join(directory, 'probe-sentinel');
  writeFileSync(fake, `#!/bin/sh\nprintf ran > "${sentinel}"\necho "codex-cli 0.174.0"\n`, {
    mode: 0o700,
  });
  driver.close();
  driver = await agentBusinessDriver({
    dataDir: directory,
    debugCredentials: { OPENAI_API_KEY: 'fixture' },
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'test', version: '1', language: 'typescript' },
  });
  for (const mode of ['production', 'debug']) {
    await start(mode, fakeCodexWorkflow(fake), mode);
    const state = await inspect(mode);
    const activation = state.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
    if (!('activationId' in activation)) throw new Error('Missing activation');
    expect(
      await request('preview', {
        runId: mode,
        mode: 'activation',
        targetActivationId: activation.activationId,
      }),
    ).toMatchObject({
      error: {
        code: -32022,
        message: 'Untrusted Codex executable',
        data: { code: 'validation_failed' },
      },
    });
    expect(existsSync(sentinel)).toBe(false);
  }
});

it('provides a finite default Codex timeout to the managed supervisor', async () => {
  const node = fakeNode(join(directory, 'codex'));
  const envelope = {
    plugin: node.runner,
    inputs: [],
    payload: { config: node.config, executable: node.config.executable },
    envelopeDigest: 'test',
  };
  const runManagedProcess = vi.fn(async () => ({ exitCode: 1, signal: null, timedOut: false }));
  const capabilities = {
    workspaceDir: directory,
    runManagedProcess,
  } as unknown as ExecutionCapabilities;
  await codexPlugin.execute(envelope, capabilities);
  expect(runManagedProcess).toHaveBeenCalledWith(
    expect.objectContaining({ timeoutMs: DEFAULT_CODEX_TIMEOUT_MS }),
  );
  expect(DEFAULT_CODEX_TIMEOUT_MS).toBe(300_000);
});

function externalWorkflow(manifest: string) {
  const original = workflow(manifest, 0, 1);
  const root = original.graphs[original.entry]!;
  const loop = root.nodes.search as LoopNode;
  const body = original.graphs[loop.bodyGraphDigest]!;
  const externalBody = {
    ...body,
    inputs: { candidate: { ...candidatePort, required: true } },
    nodes: { ...body.nodes, G: router() },
    edges: body.edges.flatMap(item =>
      item.from === 'G' ? [edge('G', 'pass', 'E'), edge('G', 'reject', 'E')] : [item],
    ),
  };
  return bundle(
    {
      ...root,
      inputs: { candidate: { ...candidatePort, required: true } },
      nodes: {
        search: {
          ...loop,
          inputMap: { candidate: 'candidate' },
          bodyGraphDigest: computeGraphDigest(externalBody),
        },
      },
    },
    externalBody,
  );
}

it.each([false, true])(
  'independently verifies external baseline CAS registration (%s)',
  async registered => {
    const candidateDigest = await put('12');
    const generatorEnvelopeDigest = computeCanonicalDigest('external-generator');
    const source = 'external fixture';
    const manifest = await evaluatorManifest(
      registered ? [{ candidateDigest, generatorEnvelopeDigest, source }] : undefined,
    );
    const candidate: ArtifactRef = {
      id: 'external',
      version: 1,
      kind: 'file',
      digest: candidateDigest,
      producerAttemptId: null,
      parents: [],
      meta: { baselineProvenance: { source, verified: true }, generatorEnvelopeDigest },
    };
    const draft = externalWorkflow(manifest);
    await start('source', draft, 'production', { candidate });
    const checkpoint = Object.values((await inspect('source')).checkpoints).find(
      item => item.completedNodeId === 'pre',
    )!;
    const { digest } = await frozenSpec(checkpoint, manifest);
    for (const runId of ['external-left', 'external-right']) {
      await fork(runId, checkpoint, draft, digest);
      await submit(runId);
      expect((await inspect(runId)).run.status).toBe('completed');
    }
    const result = await compare(digest, 'external-left', 'external-right');
    expect(result.comparable).toBe(registered);
    if (registered) {
      expect(result.verdict).toMatchObject({
        decision: 'reject',
        reasonCode: 'insufficient_improvement',
      });
    } else {
      expect(result.reasons).toContain('eval_manifest_or_policy_mismatch');
      expect(result.verdict).toBeUndefined();
    }
  },
);

it('rejects inherited incumbents whose source generator violated frozen experiment permissions', async () => {
  const manifest = await evaluatorManifest();
  const original = workflow(manifest, 10, 2);
  let generatorPermissions: Record<string, unknown> = { trustedExecution: true, network: true };
  driver.close();
  driver = businessDriver({
    dataDir: directory,
    policy: (_facts, nodeId) => ({
      permissionPolicy: nodeId === 'G' ? generatorPermissions : permissions,
    }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'inherited-perm', version: '1', language: 'typescript' },
  });
  await start('source', original);
  await submit('source');
  const source = await inspect('source');
  const checkpoint = Object.values(source.checkpoints)
    .filter(item => item.completedNodeId === 'pre')
    .at(-1)!;
  generatorPermissions = permissions;
  const { digest } = await frozenSpec(checkpoint, manifest, 'final_incumbent_allow_inherited');
  await fork('left', checkpoint, original, digest);
  await fork('right', checkpoint, original, digest);
  await submit('left');
  await submit('right');
  const result = await compare(digest, 'left', 'right');
  expect(result.comparable).toBe(false);
  expect(result.reasons).toContain('eval_manifest_or_policy_mismatch');
  expect(result.verdict).toBeUndefined();
}, 30000);

it('does not grant parent dir reads for non-standalone bin dirs and rejects non-boolean fromLastMessage', async () => {
  const { codexPlugin } = await import('../src/plugins/codex.js');
  const { codexIsolationPolicy } = await import('../src/execution/codex-toolchain.js');
  const { seatbeltProfile } = await import('../src/execution/isolation.js');
  const profile = seatbeltProfile(
    codexIsolationPolicy('/private/tmp/bin/codex', ['--version'], directory),
  );
  expect(profile).toContain('(literal "/private/tmp/bin/codex")');
  expect(profile).not.toContain('(subpath "/private/tmp")');
  const standalone = seatbeltProfile(
    codexIsolationPolicy(
      '/Users/example/.codex/packages/standalone/releases/0.174.0-aarch64-apple-darwin/bin/codex',
      ['--version'],
      directory,
    ),
  );
  expect(standalone).toContain(
    '(subpath "/Users/example/.codex/packages/standalone/releases/0.174.0-aarch64-apple-darwin")',
  );
  const badNode = fakeNode(join(directory, 'codex'));
  expect(
    codexPlugin.validateConfig(
      {
        ...badNode.config,
        outputSpecs: {
          candidate: { kind: 'file', relativePath: 'candidate.cpp', fromLastMessage: 'false' },
        },
      },
      { node: badNode },
    ).length,
  ).toBeGreaterThan(0);
});

it('validates confirmed submit before checking restarted Debug credentials', async () => {
  // Missing expectedEnvelopeDigest on codex submit must yield -32602 even if driver restarted without debugCredentials.
  registerScoreAgent(join(directory, 'codex'), 10);
  driver.close();
  driver = await agentBusinessDriver({
    dataDir: directory,
    trustedCodexExecutables: [join(directory, 'codex')],
    debugCredentials: { OPENAI_API_KEY: 'fixture' },
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'codex-submit-order', version: '1', language: 'typescript' },
  });
  await start('debug-submit-order', fakeCodexWorkflow(join(directory, 'codex')), 'debug');
  const state = await inspect('debug-submit-order');
  const activation = state.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
  if (!('activationId' in activation)) throw new Error('Missing activation');
  driver.close();
  driver = await agentBusinessDriver({
    dataDir: directory,
    trustedCodexExecutables: [join(directory, 'codex')],
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'codex-submit-order-2', version: '1', language: 'typescript' },
  });
  expect(
    await request('submit', {
      runId: 'debug-submit-order',
      actorId: 'test',
      idempotencyKey: 'no-digest-after-restart',
      targetActivationId: activation.activationId,
    }),
  ).toMatchObject({ error: { code: -32602, data: { code: 'invalid_params' } } });
});

it('compares fresh pre-loop forks and refuses unequal initial iteration budgets', async () => {
  const manifest = await evaluatorManifest();
  const original = preLoopWorkflow(manifest, 10);
  await start('source', original);
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'prepare_baseline',
  )!;
  const { digest } = await frozenSpec(checkpoint, manifest);
  for (const [runId, score, maxIterations] of [
    ['baseline', 10, 1],
    ['better', 13, 1],
    ['larger-budget', 13, 2],
  ] as const) {
    await fork(runId, checkpoint, preLoopWorkflow(manifest, score, maxIterations), digest);
    for (let round = 0; round < maxIterations; round++) {
      await submit(runId);
    }
  }
  expect(await compare(digest, 'baseline', 'better')).toMatchObject({
    comparable: true,
    reasons: [],
    verdict: { decision: 'accept' },
    controlEvidence: {
      loop_budget_mismatch: {
        valid: true,
        evidence: {
          sourceBudget: null,
          startBudgets: [
            { maxIterations: 1, startedIterations: 0, remaining: 1 },
            { maxIterations: 1, startedIterations: 0, remaining: 1 },
          ],
        },
      },
    },
  });
  expect((await compare(digest, 'baseline', 'larger-budget')).reasons).toStrictEqual([
    'loop_budget_mismatch',
  ]);

  const baseline = snapshot('baseline');
  const proposed = snapshot('better');
  const source = snapshot('source');
  const tampered = {
    ...proposed,
    events: proposed.events.map(event =>
      event.kind === 'LoopOpened'
        ? { ...event, loop: { ...event.loop, startedIterations: 1 } }
        : event,
    ),
  };
  expect(
    compareRuns(
      { experimentSpecDigest: digest, baselineRunId: 'baseline', proposedRunId: 'better' },
      driver.blobs,
      runId => (runId === 'source' ? source : runId === 'baseline' ? baseline : tampered),
      () => digest,
    ).reasons,
  ).toStrictEqual(['loop_budget_mismatch']);
});

it('pins and verifies CAS proposal attribution across DriverService restarts', async () => {
  const manifest = await evaluatorManifest();
  const baselineBundle = preLoopWorkflow(manifest, 10);
  const proposedBundle = preLoopWorkflow(manifest, 13);
  await start('source', baselineBundle);
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'prepare_baseline',
  )!;
  const { spec } = await frozenSpec(checkpoint, manifest);
  const proposal: EvolutionProposal = {
    proposalId: 'proposal-1',
    baselineBundleDigest: baselineBundle.bundleDigest,
    proposedBundleDigest: proposedBundle.bundleDigest,
    evalSpecDigest: manifest,
    targetChangeSummary: 'Improve candidate score',
    evidenceRunIds: ['source'],
  };
  const proposalDigest = await put(canonicalJson(proposal));
  const bound = {
    ...spec,
    proposalRef: { proposalId: proposal.proposalId, blobDigest: proposalDigest },
  };
  const digest = await put(canonicalJson(bound));
  await fork('baseline', checkpoint, baselineBundle, digest);
  await fork('better', checkpoint, proposedBundle, digest, proposal.proposalId);
  await submit('baseline');
  await submit('better');
  const result = await compare(digest, 'baseline', 'better');
  expect(result).toMatchObject({
    comparable: true,
    reasons: [],
    verdict: { decision: 'accept' },
    controlEvidence: {
      proposalId: proposal.proposalId,
      proposalDigest,
      proposal_mismatch: {
        valid: true,
        evidence: { proposalId: proposal.proposalId, proposalDigest },
      },
    },
  });
  expect((await compare(digest, 'better', 'baseline')).reasons).toContain(
    'proposal_bundle_mismatch',
  );

  const left = snapshot('baseline');
  const right = snapshot('better');
  const source = snapshot('source');
  const assertRejected = async (changed: ControlledExperimentSpec, reason: string) => {
    const changedDigest = await put(canonicalJson(changed));
    const result = compareRuns(
      { experimentSpecDigest: changedDigest, baselineRunId: 'baseline', proposedRunId: 'better' },
      driver.blobs,
      runId => (runId === 'source' ? source : runId === 'baseline' ? left : right),
      () => changedDigest,
    );
    expect(result.reasons).toStrictEqual([reason]);
    expect(result.comparable).toBe(false);
    expect(result.verdict).toBeUndefined();
  };
  for (const [modified, reason] of [
    [{ ...proposal, evalSpecDigest: '0'.repeat(64) }, 'proposal_eval_spec_mismatch'],
    [
      { ...proposal, proposedBundleDigest: baselineBundle.bundleDigest },
      'proposal_bundle_mismatch',
    ],
    [{ ...proposal, proposalId: 'other-proposal' }, 'proposal_mismatch'],
    [{ proposalId: proposal.proposalId }, 'proposal_invalid'],
  ] as const) {
    await assertRejected(
      {
        ...bound,
        proposalRef: { ...bound.proposalRef, blobDigest: await put(canonicalJson(modified)) },
      },
      reason,
    );
  }
  await assertRejected(
    {
      ...bound,
      proposalRef: { ...bound.proposalRef, blobDigest: '0'.repeat(64) },
    },
    'proposal_not_found',
  );
  await assertRejected(
    { ...bound, proposalRef: { ...bound.proposalRef, blobDigest: await put('{') } },
    'proposal_invalid',
  );
  const alteredOrigin = {
    ...right,
    events: right.events.map(event =>
      event.kind === 'RunInitialized'
        ? {
            ...event,
            baseline: {
              ...event.baseline,
              forkOrigin: { ...event.baseline.forkOrigin!, proposalId: 'wrong-id' },
            },
          }
        : event,
    ),
  };
  expect(
    compareRuns(
      { experimentSpecDigest: digest, baselineRunId: 'baseline', proposedRunId: 'better' },
      driver.blobs,
      runId => (runId === 'source' ? source : runId === 'baseline' ? left : alteredOrigin),
      () => digest,
    ).reasons,
  ).toStrictEqual(['proposal_mismatch']);

  const db = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    for (const runId of ['baseline', 'better']) {
      expect(
        db
          .prepare('SELECT object_ref FROM pins WHERE owner_id = ? AND object_ref = ?')
          .get(runId, proposalDigest)?.object_ref,
      ).toBe(proposalDigest);
    }
  } finally {
    db.close();
  }
  driver.close();
  driver = businessDriver({ dataDir: directory });
  await driver.recover();
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'restart', version: '1', language: 'typescript' },
  });
  expect(await compare(digest, 'baseline', 'better')).toStrictEqual(result);
});

it('compares upstream Codex candidates with base-policy auxiliary shell attempts inside the loop', async () => {
  const manifest = await evaluatorManifest();
  const executable = join(directory, 'codex-debug');
  writeFileSync(
    executable,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi\nprintf 10 > candidate.cpp\n',
    { mode: 0o700 },
  );
  registerScoreAgent(executable, 10);
  driver.close();
  driver = await agentBusinessDriver({
    dataDir: directory,
    debugCredentials: { OPENAI_API_KEY: 'offline-fixture' },
    trustedCodexExecutables: [executable],
    policy: (facts, nodeId) => ({
      permissionPolicy:
        facts.runId === 'aux-drift' && nodeId === 'helper'
          ? { ...permissions, network: true }
          : permissions,
    }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'upstream-generator', version: '1', language: 'typescript' },
  });

  const original = preLoopWorkflow(manifest, 10);
  const root = original.graphs[original.entry]!;
  const search = root.nodes.search as LoopNode;
  const body = original.graphs[search.bodyGraphDigest]!;
  const upstream = fakeNode(executable);
  const helper: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    inputs: {},
    outputs: {},
    outcomes: ['ok'],
    config: { executable: '/bin/sh', args: ['-c', 'true'], outputSpecs: {}, successOutcome: 'ok' },
  };
  const evaluateOnly = graph(
    'upstream-evaluation',
    { helper, E: body.nodes.E! },
    [edge('helper', 'ok', 'E'), edge('E', 'ok', 'again', true)],
    body.outcomes,
    { candidate: { ...candidatePort, required: true } },
  );
  const upstreamWorkflow = bundle(
    {
      ...root,
      nodes: {
        ...root.nodes,
        upstream: { ...upstream, config: { ...upstream.config, sandbox: 'read-only' } },
        search: {
          ...search,
          bodyGraphDigest: computeGraphDigest(evaluateOnly),
          inputMap: { candidate: 'candidate' },
        },
      },
      edges: [
        edge('prepare_baseline', 'pass', 'upstream'),
        edge('prepare_baseline', 'reject', 'upstream'),
        edge('upstream', 'ok', 'search'),
        ...root.edges.filter(route => route.from !== 'prepare_baseline'),
      ],
    },
    evaluateOnly,
  );

  await start('source', upstreamWorkflow, 'debug');
  await submit('source');
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'upstream',
  )!;
  const { spec } = await frozenSpec(checkpoint, manifest);
  const frozen = {
    ...spec,
    generatorPermissionPolicyDigest: computeCanonicalDigest({
      ...permissions,
      codex: {
        sandbox: 'read-only',
        isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
      },
    }),
  };
  const digest = await put(canonicalJson(frozen));
  for (const runId of ['left', 'right', 'aux-drift']) {
    await fork(runId, checkpoint, upstreamWorkflow, digest);
    await driver.waitForIdle();
    const state = await inspect(runId);
    expect(state.run.status).toBe('completed');
    expect(
      state.trajectory.attempts.some(
        attempt => attempt.nodeId === 'helper' && attempt.status === 'succeeded',
      ),
    ).toBe(true);
  }
  const accepted = await compare(digest, 'left', 'right');
  expect(accepted.comparable).toBe(true);
  expect(accepted.reasons).toStrictEqual([]);
  const rejected = await compare(digest, 'left', 'aux-drift');
  expect(rejected.comparable).toBe(false);
  expect(rejected.reasons).toContain('eval_manifest_or_policy_mismatch');
});

it('rejects a losing upstream Codex candidate whose policy differs from the winning candidate', async () => {
  const manifest = await evaluatorManifest();
  const losingExecutable = join(directory, 'codex-writer');
  const winningExecutable = join(directory, 'codex-debug');
  for (const [executable, score] of [
    [losingExecutable, 10],
    [winningExecutable, 20],
  ] as const) {
    writeFileSync(
      executable,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi\nprintf ${score} > candidate.cpp\n`,
      { mode: 0o700 },
    );
  }
  registerScoreAgent(losingExecutable, 10);
  registerScoreAgent(winningExecutable, 20);
  driver.close();
  driver = await agentBusinessDriver({
    dataDir: directory,
    debugCredentials: { OPENAI_API_KEY: 'offline-fixture' },
    trustedCodexExecutables: [losingExecutable, winningExecutable],
    policy: () => ({ permissionPolicy: permissions }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'upstream-policy-drift', version: '1', language: 'typescript' },
  });

  const original = preLoopWorkflow(manifest, 10);
  const root = original.graphs[original.entry]!;
  const search = root.nodes.search as LoopNode;
  if (search.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated loop');
  const body = original.graphs[search.bodyGraphDigest]!;
  const evaluator = body.nodes.E as ExecStepNode;
  const upstream = (executable: string, port: string, sandbox: string): ExecStepNode => {
    const generator = fakeNode(executable);
    return {
      ...generator,
      outputs: { [port]: candidatePort },
      config: {
        ...generator.config,
        sandbox,
        outputSpecs: { [port]: { kind: 'file', relativePath: 'candidate.cpp' } },
      },
    };
  };
  const evaluateOnly = graph(
    'winner-evaluation',
    { E: evaluator },
    [edge('E', 'ok', 'again', true)],
    body.outcomes,
    { candidate: { ...candidatePort, required: true } },
  );
  const workflow = bundle(
    {
      ...root,
      nodes: {
        ...root.nodes,
        loser: upstream(losingExecutable, 'losingCandidate', 'workspace-write'),
        evaluateLoser: {
          ...evaluator,
          inputs: { candidate: { ...candidatePort, required: true, fromPort: 'losingCandidate' } },
          outputs: { losingReport: evaluator.outputs.report! },
          config: { ...evaluator.config, reportOutputPort: 'losingReport' },
        },
        winner: upstream(winningExecutable, 'winningCandidate', 'read-only'),
        search: {
          ...search,
          bodyGraphDigest: computeGraphDigest(evaluateOnly),
          inputMap: { candidate: 'winningCandidate' },
          selection: {
            ...search.selection,
            baselineCandidateParentPort: 'losingCandidate',
            baselineReportParentPort: 'losingReport',
          },
        },
      },
      edges: [
        edge('prepare_baseline', 'pass', 'loser'),
        edge('prepare_baseline', 'reject', 'loser'),
        edge('loser', 'ok', 'evaluateLoser'),
        edge('evaluateLoser', 'ok', 'winner'),
        edge('winner', 'ok', 'search'),
        ...root.edges.filter(route => route.from !== 'prepare_baseline'),
      ],
    },
    evaluateOnly,
  );

  await start('source', workflow, 'debug');
  await submit('source');
  await submit('source');
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'winner',
  )!;
  const { spec } = await frozenSpec(checkpoint, manifest);
  const digest = await put(
    canonicalJson({
      ...spec,
      generatorPermissionPolicyDigest: computeCanonicalDigest({
        ...permissions,
        codex: {
          sandbox: 'read-only',
          isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
        },
      }),
    }),
  );
  for (const runId of ['left', 'right']) {
    await fork(runId, checkpoint, workflow, digest);
    await driver.waitForIdle();
    const state = await inspect(runId);
    expect(state.run.status).toBe('completed');
    expect(
      state.trajectory.loops[0]?.candidates.map(candidate => candidate.objectiveScore),
    ).toStrictEqual([10, 20]);
    expect(state.outputs?.best?.digest).toBe(await put('20'));
  }
  const result = await compare(digest, 'left', 'right');
  expect(result.comparable).toBe(false);
  expect(result.reasons).toStrictEqual(['eval_manifest_or_policy_mismatch']);
  expect(result.verdict).toBeUndefined();
}, 30000);

it.each([false, true])(
  'compares upstream Shell candidates with a distinct base policy for auxiliary Shell steps (guaranteed Gate overwrite=%s)',
  async overwrite => {
    const manifest = await evaluatorManifest();
    const generatorPermissions = { ...permissions, network: false };
    driver.close();
    driver = businessDriver({
      dataDir: directory,
      policy: (facts, nodeId) => ({
        permissionPolicy:
          nodeId === 'upstream' || (nodeId === 'helper' && facts.runId === 'aux-drift')
            ? generatorPermissions
            : permissions,
      }),
    });
    server = new RpcServer(driver);
    await call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'upstream-shell-policy', version: '1', language: 'typescript' },
    });

    const original = preLoopWorkflow(manifest, 10);
    const root = original.graphs[original.entry]!;
    const search = root.nodes.search as LoopNode;
    const body = original.graphs[search.bodyGraphDigest]!;
    const generator = body.nodes.G as ExecStepNode;
    const upstream: ExecStepNode = overwrite
      ? {
          ...generator,
          outputs: { raw: candidatePort },
          config: {
            ...generator.config,
            outputSpecs: { raw: { kind: 'file', relativePath: 'candidate' } },
          },
        }
      : generator;
    const helper: ExecStepNode = {
      kind: 'exec',
      runner: { id: 'shell-exec', version: 1 },
      inputs: {},
      outputs: overwrite ? { candidate: candidatePort } : {},
      outcomes: ['ok'],
      config: {
        executable: '/bin/sh',
        args: ['-c', overwrite ? 'printf 99 > candidate' : 'true'],
        outputSpecs: overwrite ? { candidate: { kind: 'file', relativePath: 'candidate' } } : {},
        successOutcome: 'ok',
      },
    };
    const gate: GateNode = {
      kind: 'gate',
      outcomes: ['pass'],
      inputs: { candidate: { ...candidatePort, required: false, fromPort: 'raw' } },
    };
    const inputPort = overwrite ? 'raw' : 'candidate';
    const evaluateOnly = graph(
      'upstream-shell-evaluation',
      { helper, ...(overwrite ? { gate } : {}), E: body.nodes.E! },
      [
        edge('helper', 'ok', overwrite ? 'gate' : 'E'),
        ...(overwrite ? [edge('gate', 'pass', 'E')] : []),
        edge('E', 'ok', 'again', true),
      ],
      body.outcomes,
      { [inputPort]: { ...candidatePort, required: true } },
    );
    const upstreamWorkflow = bundle(
      {
        ...root,
        nodes: {
          ...root.nodes,
          upstream,
          search: {
            ...search,
            bodyGraphDigest: computeGraphDigest(evaluateOnly),
            inputMap: { [inputPort]: inputPort },
          },
        },
        edges: [
          edge('prepare_baseline', 'pass', 'upstream'),
          edge('prepare_baseline', 'reject', 'upstream'),
          edge('upstream', 'ok', 'search'),
          ...root.edges.filter(route => route.from !== 'prepare_baseline'),
        ],
      },
      evaluateOnly,
    );
    await start('source', upstreamWorkflow, 'debug');
    await submit('source');
    const checkpoint = Object.values((await inspect('source')).checkpoints).find(
      item => item.completedNodeId === 'upstream',
    )!;
    const { spec } = await frozenSpec(checkpoint, manifest);
    const digest = await put(
      canonicalJson({
        ...spec,
        generatorPermissionPolicyDigest: computeCanonicalDigest(generatorPermissions),
      }),
    );
    for (const runId of ['left', 'right', 'aux-drift']) {
      await fork(runId, checkpoint, upstreamWorkflow, digest);
      await driver.waitForIdle();
      if (overwrite) {
        const gate = (await inspect(runId)).openGates[0]!;
        expect(gate.bindings[0]?.ref.digest).toBe(await put('10'));
        await call('decide_gate', {
          runId,
          idempotencyKey: gate.gateInstanceId,
          decisionId: gate.gateInstanceId,
          gateInstanceId: gate.gateInstanceId,
          bindingDigest: gate.bindingDigest,
          actorId: 'test',
          outcome: 'pass',
        });
        await driver.waitForIdle();
      }
      const state = await inspect(runId);
      expect(state.outputs?.best?.digest).toBe(await put('10'));
      expect(state.run.status).toBe('completed');
      expect(
        state.trajectory.attempts.some(
          attempt => attempt.nodeId === 'helper' && attempt.status === 'succeeded',
        ),
      ).toBe(true);
    }
    const accepted = await compare(digest, 'left', 'right');
    expect(accepted.comparable).toBe(true);
    expect(accepted.reasons).toStrictEqual([]);
    const rejected = await compare(digest, 'left', 'aux-drift');
    expect(rejected.comparable).toBe(false);
    expect(rejected.reasons).toStrictEqual(['eval_manifest_or_policy_mismatch']);
  },
  30000,
);

it('preserves Shell producer correlation across a diamond into an optional Gate', async () => {
  const manifest = await evaluatorManifest();
  const generatorPermissions = { ...permissions, network: false };
  driver.close();
  driver = businessDriver({
    dataDir: directory,
    policy: (facts, nodeId) => ({
      permissionPolicy:
        nodeId === 'upstream' ||
        nodeId === 'generateRaw' ||
        (nodeId === 'auxiliary' && facts.runId === 'aux-drift')
          ? generatorPermissions
          : permissions,
    }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'diamond-policy', version: '1', language: 'typescript' },
  });
  const original = preLoopWorkflow(manifest, 10);
  const root = original.graphs[original.entry]!;
  const search = root.nodes.search as LoopNode;
  const body = original.graphs[search.bodyGraphDigest]!;
  const upstream = body.nodes.G as ExecStepNode;
  const auxiliary: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    inputs: {},
    outputs: { candidate: candidatePort },
    outcomes: ['ok'],
    config: {
      executable: '/bin/sh',
      args: ['-c', 'printf 99 > candidate'],
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate' } },
      successOutcome: 'ok',
    },
  };
  const generateRaw: ExecStepNode = {
    ...auxiliary,
    outputs: { raw: candidatePort },
    config: {
      ...auxiliary.config,
      args: ['-c', 'printf 20 > candidate'],
      outputSpecs: { raw: { kind: 'file', relativePath: 'candidate' } },
    },
  };
  const gate: GateNode = {
    kind: 'gate',
    outcomes: ['pass'],
    inputs: { candidate: { ...candidatePort, required: false, fromPort: 'raw' } },
  };
  const diamond = graph(
    'diamond-optional-gate',
    { branch: router(undefined, 'auto'), auxiliary, generateRaw, gate, E: body.nodes.E! },
    [
      edge('branch', 'pass', 'auxiliary'),
      edge('branch', 'reject', 'gate'),
      edge('auxiliary', 'ok', 'generateRaw'),
      edge('generateRaw', 'ok', 'gate'),
      edge('gate', 'pass', 'E'),
      edge('E', 'ok', 'again', true),
    ],
    body.outcomes,
    { candidate: { ...candidatePort, required: true } },
  );
  const workflow = bundle(
    {
      ...root,
      nodes: {
        ...root.nodes,
        upstream,
        search: {
          ...search,
          bodyGraphDigest: computeGraphDigest(diamond),
          inputMap: { candidate: 'candidate' },
        },
      },
      edges: [
        edge('prepare_baseline', 'pass', 'upstream'),
        edge('prepare_baseline', 'reject', 'upstream'),
        edge('upstream', 'ok', 'search'),
        ...root.edges.filter(route => route.from !== 'prepare_baseline'),
      ],
    },
    diamond,
  );
  await start('source', workflow, 'debug');
  await submit('source');
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'upstream',
  )!;
  const { spec } = await frozenSpec(checkpoint, manifest);
  const digest = await put(
    canonicalJson({
      ...spec,
      generatorPermissionPolicyDigest: computeCanonicalDigest(generatorPermissions),
    }),
  );
  for (const runId of ['left', 'right', 'aux-drift']) {
    await fork(runId, checkpoint, workflow, digest);
    await driver.waitForIdle();
    const waiting = await inspect(runId);
    const gate = waiting.openGates[0]!;
    expect(gate.bindings[0]?.ref.digest).toBe(await put('20'));
    expect(
      waiting.trajectory.attempts.some(
        attempt => attempt.nodeId === 'auxiliary' && attempt.status === 'succeeded',
      ),
    ).toBe(true);
    await call('decide_gate', {
      runId,
      idempotencyKey: gate.gateInstanceId,
      decisionId: gate.gateInstanceId,
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      actorId: 'test',
      outcome: 'pass',
    });
    await driver.waitForIdle();
    const state = await inspect(runId);
    expect(state.run.status).toBe('completed');
    expect(state.outputs?.best?.digest).toBe(await put('20'));
  }
  const accepted = await compare(digest, 'left', 'right');
  expect(accepted.comparable).toBe(true);
  expect(accepted.reasons).toStrictEqual([]);
  const rejected = await compare(digest, 'left', 'aux-drift');
  expect(rejected.comparable).toBe(false);
  expect(rejected.reasons).toStrictEqual(['eval_manifest_or_policy_mismatch']);
}, 30000);

it('distinguishes auxiliary and candidate call sites sharing the same Shell graph', async () => {
  const manifest = await evaluatorManifest();
  const generatorPermissions = { ...permissions, network: false };
  driver.close();
  driver = businessDriver({
    dataDir: directory,
    policy: (facts, nodeId) => ({
      permissionPolicy:
        nodeId === 'shared' &&
        (facts.runId === 'aux-drift' ||
          Object.values(facts.frames).some(
            frame =>
              frame.status === 'active' && frame.graphPath.at(-1)?.nodeId === 'candidateCall',
          ))
          ? generatorPermissions
          : permissions,
    }),
  });
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'shared-call-policy', version: '1', language: 'typescript' },
  });
  const original = preLoopWorkflow(manifest, 10);
  const root = original.graphs[original.entry]!;
  const search = root.nodes.search as LoopNode;
  const body = original.graphs[search.bodyGraphDigest]!;
  const shared = graph(
    'shared-shell',
    { shared: { ...(body.nodes.G as ExecStepNode), activationMode: 'auto' } },
    [edge('shared', 'ok', 'done', true)],
    { done: { outputs: { candidate: candidatePort } } },
  );
  const graphDigest = computeGraphDigest(shared);
  const calledBody = graph(
    'two-call-sites',
    {
      auxiliaryCall: { kind: 'call', graphDigest, inputMap: {}, outputMaps: { done: {} } },
      candidateCall: {
        kind: 'call',
        graphDigest,
        inputMap: {},
        outputMaps: { done: { candidate: 'candidate' } },
      },
      E: body.nodes.E!,
    },
    [
      edge('auxiliaryCall', 'done', 'candidateCall'),
      edge('candidateCall', 'done', 'E'),
      edge('E', 'ok', 'again', true),
    ],
    body.outcomes,
  );
  const workflow = bundle(
    {
      ...root,
      nodes: {
        ...root.nodes,
        search: { ...search, bodyGraphDigest: computeGraphDigest(calledBody) },
      },
    },
    calledBody,
    shared,
  );
  await start('source', workflow, 'debug');
  await driver.waitForIdle();
  const checkpoint = Object.values((await inspect('source')).checkpoints).find(
    item => item.completedNodeId === 'prepare_baseline',
  )!;
  const { spec } = await frozenSpec(checkpoint, manifest);
  const digest = await put(
    canonicalJson({
      ...spec,
      generatorPermissionPolicyDigest: computeCanonicalDigest(generatorPermissions),
    }),
  );
  for (const runId of ['left', 'right', 'aux-drift']) {
    await fork(runId, checkpoint, workflow, digest);
    await driver.waitForIdle();
    const state = await inspect(runId);
    expect(state.run.status).toBe('completed');
    expect(state.outputs?.best?.digest).toBe(await put('10'));
    const paths = state.trajectory.attempts
      .filter(attempt => attempt.nodeId === 'shared')
      .map(attempt => state.frames[attempt.frameInstanceId]!.graphPath);
    expect(paths).toStrictEqual([
      [
        { nodeId: 'search', slot: 'loop_body' },
        { nodeId: 'auxiliaryCall', slot: 'call' },
      ],
      [
        { nodeId: 'search', slot: 'loop_body' },
        { nodeId: 'candidateCall', slot: 'call' },
      ],
    ]);
  }
  const accepted = await compare(digest, 'left', 'right');
  expect(accepted.comparable).toBe(true);
  expect(accepted.reasons).toStrictEqual([]);
  const rejected = await compare(digest, 'left', 'aux-drift');
  expect(rejected.comparable).toBe(false);
  expect(rejected.reasons).toStrictEqual(['eval_manifest_or_policy_mismatch']);
}, 30000);

it('runs trusted attributed native scoring forks at the ordinary evaluator report boundary', async () => {
  driver.close();
  const owner = (newRuns: boolean, attributed = true) =>
    businessDriver({
      dataDir: directory,
      langGraphOrchestration: newRuns,
      langGraphAttributedEvaluation: attributed,
      policy: () => ({ permissionPolicy: permissions }),
    });
  driver = owner(true, false);
  server = new RpcServer(driver);
  const handshake = () =>
    call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'attributed native fixture', version: '1', language: 'typescript' },
    });
  await handshake();
  const manifest = await evaluatorManifest();
  expect(
    await request('run', {
      runId: 'not-opted-in',
      bundle: preLoopWorkflow(manifest, 10, 1),
      runMode: 'production',
      parameters: { route: { score: 12 } },
      entryArtifacts: {},
      idempotencyKey: 'disabled-attributed',
    }),
  ).toMatchObject({ error: { data: { code: 'validation_failed' } } });
  expect(await request('inspect', { runId: 'not-opted-in' })).toHaveProperty('error');
  driver.close();
  driver = owner(true);
  server = new RpcServer(driver);
  await handshake();
  await start('source', preLoopWorkflow(manifest, 10, 1));
  const original = await inspect('source');
  const prior = snapshot('source').events;
  expect(prior[0]?.kind).toBe('RunInitializedLangGraphAttributedLoopV1');
  const checkpoint = Object.values(original.checkpoints).find(
    point => point.completedNodeId === 'prepare_baseline',
  )!;
  expect(checkpoint).toBeDefined();
  const { spec, digest } = await frozenSpec(checkpoint, manifest);
  const driftedSpec = await put(
    canonicalJson({ ...spec, evalGateSpec: { ...spec.evalGateSpec, direction: 'minimize' } }),
  );
  for (const experimentSpecDigest of [undefined, driftedSpec]) {
    const runId = `invalid-scored-${experimentSpecDigest ? 'drift' : 'missing'}`;
    expect(
      await request('fork', {
        newRunId: runId,
        sourceRunId: 'source',
        checkpointId: checkpoint.checkpointId,
        draftBundle: preLoopWorkflow(manifest, 10, 1),
        experimentSpecDigest,
        idempotencyKey: runId,
      }),
    ).toMatchObject({ error: { data: { code: 'fork_rejected' } } });
    expect(await request('inspect', { runId })).toHaveProperty('error');
  }
  for (const [id, score] of [
    ['baseline', 10],
    ['better', 13],
    ['worse', 11],
  ] as const) {
    await fork(id, checkpoint, preLoopWorkflow(manifest, score, 1), digest);
    expect(snapshot(id).events[0]?.kind).toBe('RunInitializedLangGraphScoredForkV1');
  }
  await driver.waitForIdle();
  driver.close();
  driver = owner(false);
  await driver.recover();
  server = new RpcServer(driver);
  await handshake();
  for (const id of ['baseline', 'better', 'worse']) {
    await submit(id);
    const snap = snapshot(id);
    const selected = Object.values(snap.facts.loopActivations)[0]!;
    const winner = selected.candidates[selected.incumbentIndex!]!;
    const evaluator = snap.facts.attempts[winner.reportRef.producerAttemptId!];
    expect(evaluator).toMatchObject({ status: 'succeeded', runner: { id: 'shell-evaluator' } });
    expect(winner.iterationFrameId).toBe(evaluator?.frameInstanceId);
    expect((await inspect(id)).run.status).toBe('completed');
  }
  expect(await compare(digest, 'baseline', 'better')).toMatchObject({
    comparable: true,
    verdict: { decision: 'accept', reasonCode: 'improved' },
  });
  expect(await compare(digest, 'baseline', 'worse')).toMatchObject({
    comparable: true,
    verdict: { decision: 'reject', reasonCode: 'insufficient_improvement' },
  });
  expect(
    await compare(digest, 'baseline', 'better', {
      evalGateSpec: { ...spec.evalGateSpec, evalSpecDigest: '0'.repeat(64) },
    }),
  ).toMatchObject({
    comparable: false,
    reasons: ['experiment_binding_mismatch'],
  });
  expect(snapshot('source').events).toEqual(prior);
});
