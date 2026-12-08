import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { type ControlledExperimentSpec, compareRuns, DriverService } from '../src/index.js';
import { codexPlugin, DEFAULT_CODEX_TIMEOUT_MS } from '../src/plugins/codex.js';
import { bundleFor, router } from './fixtures/workflow.js';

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
  driver = new DriverService({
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

const candidatePort = { kind: 'file' } as const;
const reportPort = { kind: 'eval-report' } as const;

function workflow(digest: string, score: number, maxIterations = 2) {
  const generator: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate: candidatePort },
    outcomes: ['ok'],
    config: {
      executable: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync('candidate', '${score}')`],
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate' } },
      successOutcome: 'ok',
    },
  };
  const evaluator: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-evaluator', version: 1 },
    inputs: { candidate: { ...candidatePort, required: true } },
    outputs: { report: reportPort },
    outcomes: ['ok'],
    config: {
      candidatePort: 'candidate',
      reportOutputPort: 'report',
      evalSpecDigest: digest,
      passOutcome: 'ok',
      failOutcome: 'ok',
    },
  };
  const body = graph(
    'body',
    { pre: router(undefined, 'auto'), G: generator, E: evaluator },
    [
      edge('pre', 'pass', 'G'),
      edge('pre', 'reject', 'G'),
      edge('G', 'ok', 'E'),
      edge('E', 'ok', 'again', true),
    ],
    { again: { outputs: { candidate: candidatePort, report: reportPort } } },
  );
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: {},
    carry: {},
    budget: { maxIterations },
    continueOutcomes: ['again'],
    stopOutcomes: [],
    selection: {
      kind: 'best_evaluated',
      candidateBodyPort: 'candidate',
      reportBodyPort: 'report',
      evalSpecDigest: digest,
      objectiveMetric: 'score',
      direction: 'maximize',
      bestCandidateParentPort: 'best',
      bestReportParentPort: 'bestReport',
    },
  };
  return bundle(
    graph(
      'root',
      { search: loop },
      [
        edge('search', 'completed_with_incumbent', 'done', true),
        edge('search', 'target_met', 'done', true),
        edge('search', 'no_valid_candidate', 'bad', true),
      ],
      { done: { outputs: { best: candidatePort, bestReport: reportPort } }, bad: { outputs: {} } },
    ),
    body,
  );
}

async function evaluatorManifest(
  verifiedBaselines?: readonly {
    candidateDigest: string;
    generatorEnvelopeDigest: string;
    source: string;
  }[],
) {
  const verifierDigest = await put(
    'import json,sys,pathlib\npathlib.Path(sys.argv[4]).write_text(json.dumps({"hardGatePassed":True,"metrics":{"score":int(pathlib.Path(sys.argv[1]).read_text())}}))\n',
  );
  const testSetDigest = await put('[]');
  const referenceOutputDigest = await put('[]');
  return put(
    canonicalJson({
      verifierDigest,
      testSetDigest,
      referenceOutputDigest,
      toolchain: { version: 'offline', verifierExecutable: '/usr/bin/python3' },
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
) {
  await call('fork', {
    newRunId: runId,
    sourceRunId: 'source',
    checkpointId: checkpoint.checkpointId,
    draftBundle,
    experimentSpecDigest,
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

it('injects only explicit Debug Codex credentials inside the actual filesystem boundary', async () => {
  if (process.platform !== 'darwin') {
    return;
  }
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
printf isolated > candidate.cpp
`,
    { mode: 0o700 },
  );
  driver.close();
  driver = new DriverService({
    dataDir: directory,
    debugCredentials: { CODEX_HOME: auth },
    trustedCodexExecutables: [fake],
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
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
}, 15000);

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
  driver = new DriverService({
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
  driver = new DriverService({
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
  const { isolatedCodexCommand } = await import('../src/execution/codex-toolchain.js');
  if (process.platform === 'darwin') {
    const command = isolatedCodexCommand('/private/tmp/bin/codex', ['--version'], directory);
    const profile = command.args[1]!;
    expect(profile).toContain('(literal "/private/tmp/bin/codex")');
    expect(profile).not.toContain('(subpath "/private/tmp")');
    const standalone = isolatedCodexCommand(
      '/Users/example/.codex/packages/standalone/releases/0.174.0-aarch64-apple-darwin/bin/codex',
      ['--version'],
      directory,
    );
    expect(standalone.args[1]).toContain(
      '(subpath "/Users/example/.codex/packages/standalone/releases/0.174.0-aarch64-apple-darwin")',
    );
  }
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

  // Missing expectedEnvelopeDigest on codex submit must yield -32602 even if driver restarted without debugCredentials.
  driver.close();
  driver = new DriverService({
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
  driver = new DriverService({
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
