import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest,
  computeGraphDigest,
  type ExecStepNode,
  type GraphDef,
  type LoopNode,
} from '@adf/kernel';
import { type InspectRunResult, type MutationResult, RpcServer } from '@adf/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bundle, edge, graph } from '../../../fixtures/templates/kernel.js';
import { DriverService } from '../src/driver.js';
import {
  hostCompiler as testCompiler,
  hostPython as testPython,
} from '../src/execution/host-tools.js';
import { offlineEvaluationRegistry, registerNumericVerifier } from './fixtures/offline-host.js';
import { bundleFor, router } from './fixtures/workflow.js';

let directory: string;
let driver: DriverService;
let server: RpcServer;
let sequence = 0;

async function connect(
  options: ConstructorParameters<typeof DriverService>[0] = { dataDir: directory },
): Promise<void> {
  driver = new DriverService(options);
  await driver.recover();
  server = new RpcServer(driver);
  const response = await rpc('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'stage2b', version: '1', language: 'typescript' },
  });
  expect(response).toMatchObject({ result: { capabilities: { durableExecution: true } } });
}
async function rpc(method: string, params: Record<string, unknown>) {
  return (await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params }))!;
}
async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const response = await rpc(method, params);
  if ('error' in response) {
    throw new Error(JSON.stringify(response.error));
  }
  return response.result as T;
}
async function inspect(runId: string): Promise<InspectRunResult> {
  return call('inspect', { runId });
}
async function create(
  runId: string,
  workflow: ReturnType<typeof bundle>,
  mode = 'production',
  entryArtifacts: Record<string, ArtifactRef> = {},
): Promise<MutationResult> {
  return call('run', {
    runId,
    bundle: workflow,
    runMode: mode,
    idempotencyKey: runId,
    parameters: { route: { score: 12 } },
    entryArtifacts,
  });
}
function shell(args: string[], output = false): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    activationMode: 'auto',
    config: {
      executable: process.execPath,
      args,
      successOutcome: 'ok',
      outputSpecs: output ? { candidate: { kind: 'file', relativePath: 'candidate.cpp' } } : {},
    },
    outcomes: ['ok'],
    inputs: {},
    outputs: output ? { candidate: { kind: 'file' } } : {},
    writeScope: 'repo',
  };
}
function queryExecution(runId: string): Record<string, unknown> {
  const db = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    return db
      .prepare('SELECT * FROM executions WHERE run_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(runId)!;
  } finally {
    db.close();
  }
}
async function until(predicate: () => boolean, timeout = 4000): Promise<void> {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    if (performance.now() > deadline) {
      throw new Error('Timed out waiting for execution');
    }
    await delay(20);
  }
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-2b-'));
  await connect();
});
afterEach(async () => {
  await driver.waitForIdle();
  driver.close();
  rmSync(directory, { recursive: true, force: true });
});

it('executes a sealed shell envelope and refuses an untrusted Debug command', async () => {
  const workflow = bundleFor({ tool: shell(['-e', 'process.exit(0)']) });
  await create('shell', workflow);
  await driver.waitForIdle();
  expect((await inspect('shell')).run.status).toBe('completed');
  expect(queryExecution('shell')).toMatchObject({ phase: 'succeeded', stop_fence: 0 });
  expect(
    await rpc('run', {
      runId: 'debug-shell',
      bundle: workflow,
      runMode: 'debug',
      idempotencyKey: 'debug',
      parameters: {},
      entryArtifacts: {},
    }),
  ).toMatchObject({ error: { code: -32040 } });
});

it('fences cancellation and stops an obstinate descendant before releasing the write lock', async () => {
  const descendant =
    "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('ready', 'ready'); setInterval(() => require('node:fs').appendFileSync('writes', '.'), 20)";
  const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio:'ignore'}).unref();`;
  driver.close();
  await connect({ dataDir: directory, stopGraceMs: 100 });
  await create('stop', bundleFor({ tool: shell(['-e', parent]) }));
  await until(() => {
    const row = queryExecution('stop');
    return row.phase === 'launched' && existsSync(join(String(row.workspace_path), 'ready'));
  });
  await call('cancel', { runId: 'stop', actorId: 'test', idempotencyKey: 'cancel' });
  await driver.waitForIdle();
  expect(queryExecution('stop')).toMatchObject({
    phase: 'stopped',
    stop_fence: 1,
    external_effect_state: 'unknown',
  });
  const path = join(String(queryExecution('stop').workspace_path), 'writes');
  const writes = readFileSync(path, 'utf8');
  await delay(100);
  expect(readFileSync(path, 'utf8')).toBe(writes);
  expect((await inspect('stop')).run.status).toBe('cancelled');
});

const candidatePort = { kind: 'file' } as const;
const reportPort = { kind: 'eval-report' } as const;

function goldenBundle(evalSpecDigest: string): ReturnType<typeof bundle> {
  const script = `const fs = require('node:fs'); const previous = fs.existsSync('previous.cpp') ? Number(fs.readFileSync('previous.cpp','utf8').match(/C(\\d)/)[1]) : 0; const index = previous + 1; const score = [0,11,9,13,0][index]; fs.writeFileSync('candidate.cpp', index === 4 ? '// C4\\ninvalid c++' : '// C'+index+'\\n#include <iostream>\\nint main(){ std::cout << 42 << " " << '+score+'; }\\n');`;
  const generator: ExecStepNode = {
    ...shell(['-e', script], true),
    inputs: { previous: { ...candidatePort, required: false } },
    config: { ...shell(['-e', script], true).config, inputFiles: { previous: 'previous.cpp' } },
  };
  const evaluator: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-evaluator', version: 1 },
    outcomes: ['ok'],
    inputs: { candidate: { ...candidatePort, required: true } },
    outputs: { report: reportPort },
    config: {
      candidatePort: 'candidate',
      reportOutputPort: 'report',
      evalSpecDigest,
      passOutcome: 'ok',
      failOutcome: 'ok',
    },
  };
  const body = graph(
    'body',
    { G: generator, E: evaluator },
    [edge('G', 'ok', 'E'), edge('E', 'ok', 'again', true)],
    { again: { outputs: { candidate: candidatePort, report: reportPort } } },
    { previous: { ...candidatePort, required: false } },
  );
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: {},
    carry: { previous: { fromBodyOutputPort: 'candidate' } },
    budget: { maxIterations: 4 },
    continueOutcomes: ['again'],
    stopOutcomes: [],
    selection: {
      kind: 'best_evaluated',
      candidateBodyPort: 'candidate',
      reportBodyPort: 'report',
      evalSpecDigest,
      objectiveMetric: 'score',
      direction: 'maximize',
      bestCandidateParentPort: 'best',
      bestReportParentPort: 'bestReport',
    },
  };
  const outputs = { best: candidatePort, bestReport: reportPort };
  const root: GraphDef = graph(
    'root',
    { search: loop },
    [
      edge('search', 'completed_with_incumbent', 'done', true),
      edge('search', 'target_met', 'done', true),
      edge('search', 'no_valid_candidate', 'bad', true),
    ],
    { done: { outputs }, bad: { outputs: {} } },
  );
  return bundle(root, body);
}

const goldenVerifier = `import json, subprocess, sys, pathlib, os
candidate, tests, expected, result = sys.argv[1:5]
runner = os.environ['ADF_CANDIDATE_RUNNER']
compile = subprocess.run([runner, ${JSON.stringify(testCompiler())}, candidate, '-o', 'candidate', *sys.argv[5:]], capture_output=True)
if compile.returncode in (125, 126, 127, 71):
    raise RuntimeError('candidate isolation unavailable')
if compile.returncode:
    report = {'hardGatePassed': False, 'metrics': {}, 'failureCategory': 'candidate_compile_error'}
else:
    values = subprocess.check_output([runner, str(pathlib.Path('candidate').resolve())]).decode().split()
    passed = values[0] == pathlib.Path(expected).read_text().strip()
    report = {'hardGatePassed': passed, 'metrics': {'score': int(values[1])}}
    if not passed: report['failureCategory'] = 'correctness_failed'
pathlib.Path(result).write_text(json.dumps(report))
`;

async function putManifest(verifier: string, toolchain?: Record<string, string>): Promise<string> {
  const verifierDigest = (await driver.blobs.putBytes(Buffer.from(verifier))).digest;
  const testSetDigest = (await driver.blobs.putBytes(Buffer.from('[]'))).digest;
  const referenceOutputDigest = (await driver.blobs.putBytes(Buffer.from('42'))).digest;
  const manifest = {
    verifierDigest,
    toolchain: toolchain ?? {
      verifierExecutable: testPython(),
      version: execFileSync(testCompiler(), ['--version'], { encoding: 'utf8' }).split('\n')[0]!,
    },
    compilerArgs: [],
    testSetDigest,
    referenceOutputDigest,
    metric: 'score',
    direction: 'maximize',
    aggregation: 'single',
  };
  return (await driver.blobs.putBytes(Buffer.from(canonicalJson(manifest)))).digest;
}
it('[os-candidate] runs four real clang++ evaluation iterations, preserves C3 and reopens its CAS artifact', async () => {
  const digest = await putManifest(goldenVerifier);
  await create('golden', goldenBundle(digest));
  await driver.waitForIdle();
  const state = await inspect('golden');
  expect(state.run.status).toBe('completed');
  expect(state.trajectory.loops[0]?.candidates.map(record => record.iteration)).toStrictEqual([
    1, 2, 3, 4,
  ]);
  expect(state.trajectory.loops[0]?.incumbent?.iteration).toBe(3);
  expect(state.trajectory.loops[0]?.candidates[3]?.reportRef.evalReport).toMatchObject({
    hardGatePassed: false,
    failureCategory: 'candidate_compile_error',
  });
  const database = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  const selected = database
    .prepare(
      "SELECT payload_json FROM events WHERE run_id = 'golden' AND kind = 'LoopCandidateRecorded' ORDER BY event_seq",
    )
    .all()
    .map(row => JSON.parse(String(row.payload_json)).nextIncumbentIndex);
  expect(selected).toStrictEqual([0, 0, 2, 2]);
  const evaluations = database
    .prepare(
      "SELECT phase, workspace_path FROM executions WHERE run_id = 'golden' AND runner_id = 'shell-evaluator' ORDER BY rowid",
    )
    .all();
  database.close();
  expect(evaluations.map(row => row.phase)).toStrictEqual([
    'succeeded',
    'succeeded',
    'succeeded',
    'succeeded',
  ]);
  expect(
    evaluations
      .slice(0, 3)
      .every(row => existsSync(join(String(row.workspace_path), 'build/candidate'))),
  ).toBe(true);
  expect(existsSync(join(String(evaluations[3]?.workspace_path), 'build/candidate'))).toBe(false);
  const candidate = state.outputs!.best!;
  expect(driver.blobs.read(candidate.digest).toString()).toContain('// C3');
  rmSync(join(directory, 'workspaces'), { recursive: true });
  driver.close();
  await connect();
  expect((await inspect('golden')).outputs?.best).toStrictEqual(candidate);
  const source = join(directory, 'recovered.cpp');
  writeFileSync(source, driver.blobs.read(candidate.digest));
  const executable = join(directory, 'recovered');
  execFileSync(testCompiler(), [source, '-o', executable]);
  expect(execFileSync(executable, { encoding: 'utf8' })).toBe('42 13');
}, 30000);

it('imports Git entry pins, isolates a trusted Debug checkout and restores output commit from managed storage after workspace removal', async () => {
  const source = join(directory, 'source');
  mkdirSync(source);
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', source, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  writeFileSync(join(source, 'file.txt'), 'original');
  git('add', 'file.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial');
  const sha = git('rev-parse', 'HEAD');
  const refs = git('show-ref');
  const config = readFileSync(join(source, '.git', 'config'));
  driver.close();
  await connect({
    dataDir: directory,
    repositories: { repo: source },
    policy: () => ({ permissionPolicy: { trustedExecution: true } }),
  });
  const ref: ArtifactRef = {
    id: 'entry',
    version: 1,
    digest: sha,
    kind: 'git-ref',
    producerAttemptId: null,
    parents: [],
    gitRef: { repoId: 'repo', baseCommit: sha, headCommit: sha },
  };
  const script =
    "require('node:fs').writeFileSync('checkout/file.txt','changed'); const git = require('node:child_process').execFileSync; git('/usr/bin/git', ['-C','checkout','add','file.txt']); git('/usr/bin/git', ['-C','checkout','-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','debug change']);";
  const node: ExecStepNode = {
    ...shell(['-e', script]),
    inputs: { repo: { kind: 'git-ref', required: true } },
    outputs: { snapshot: { kind: 'git-ref' } },
    config: {
      ...shell(['-e', script]).config,
      inputFiles: { repo: 'checkout' },
      outputSpecs: { snapshot: { kind: 'git-ref', repoId: 'repo', relativePath: 'checkout' } },
    },
  };
  const root = graph(
    'repo',
    { edit: node },
    [edge('edit', 'ok', 'done', true)],
    { done: { outputs: { snapshot: { kind: 'git-ref' } } } },
    { repo: { kind: 'git-ref' } },
  );
  await create('git', bundle(root), 'debug', { repo: ref });
  await driver.waitForIdle();
  const state = await inspect('git');
  expect(state.run.status).toBe('completed');
  const snapshot = state.outputs!.snapshot!;
  expect(snapshot.gitRef?.baseCommit).toBe(sha);
  expect(snapshot.gitRef?.headCommit).not.toBe(sha);
  expect(git('show-ref')).toBe(refs);
  expect(readFileSync(join(source, '.git', 'config'))).toStrictEqual(config);
  expect(readFileSync(join(source, 'file.txt'), 'utf8')).toBe('original');
  const db = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  const pin = String(
    db
      .prepare("SELECT object_ref FROM pins WHERE object_kind = 'git_ref' AND object_ref LIKE ?")
      .get(`%:${snapshot.gitRef!.headCommit}`)?.object_ref,
  );
  db.close();
  rmSync(join(directory, 'workspaces'), { recursive: true });
  driver.close();
  await connect();
  const { GitStore } = await import('../src/storage/git-store.js');
  const restored = join(directory, 'restored');
  new GitStore(driver.blobs.dataDir).checkout(pin, restored);
  expect(readFileSync(join(restored, 'file.txt'), 'utf8')).toBe('changed');
  expect(readdirSync(join(restored, '.git'))).toContain('config');
}, 15000);

async function seedCrash(
  runId: string,
  phase: 'before-go' | 'raw' | 'staged' | 'stopping' | 'unknown' | 'live' | 'lost-tree',
  reopenOptions?: ConstructorParameters<typeof DriverService>[0],
) {
  const { OwnerLock } = await import('../src/storage/owner-lock.js');
  const { SqliteStore } = await import('../src/storage/sqlite-store.js');
  const { BlobStore } = await import('../src/storage/blob-store.js');
  const { Compiler } = await import('../src/compiler.js');
  const { PluginRegistry } = await import('../src/plugins/registry.js');
  const { append } = await import('../src/run-state.js');
  const { initRun, advance } = await import('@adf/kernel');
  const { createWorkspace } = await import('../src/execution/workspace.js');
  const { Supervisor } = await import('../src/execution/supervisor.js');
  driver.close();
  const owner = OwnerLock.tryAcquire(directory)!;
  const store = new SqliteStore(owner);
  const blobs = new BlobStore(directory);
  const compiler = new Compiler(new PluginRegistry(), blobs);
  const detached =
    "require('node:fs').writeFileSync('ready','yes'); setTimeout(()=>require('node:fs').writeFileSync('late','done'),600)";
  const command =
    phase === 'lost-tree'
      ? `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(detached)}],{detached:true,stdio:'ignore'}).unref(); setTimeout(()=>{},150)`
      : phase === 'unknown' || phase === 'live'
        ? 'setTimeout(() => {}, 1600)'
        : 'process.exit(0)';
  const workflow = bundleFor({ tool: shell(['-e', command]) });
  const meta = { now: '2026-12-08T00:00:00.000Z' };
  const initialized = initRun(
    { runId, bundle: workflow, runMode: 'production', parameters: {}, entryArtifacts: {} },
    meta,
  );
  const initial = append(null, initialized);
  store.commit({ before: null, after: initial, intents: initialized.intents });
  const compile = initialized.intents.find(intent => intent.kind === 'compile')!;
  const compiled = advance(
    initial.facts,
    {
      kind: 'AttemptReported',
      id: compile.id,
      state: 'compiled',
      attemptId: compile.attemptId,
      compiledContext: compiler.compile(initial.facts, compile),
    },
    meta,
  );
  const running = append(initial, compiled);
  store.commit({ before: initial, after: running, intents: compiled.intents, completed: compile });
  const start = compiled.intents.find(intent => intent.kind === 'start')!;
  expect(store.claimStart(running, start)).toBe(true);
  const workspace = createWorkspace(
    blobs.dataDir,
    runId,
    running.facts.attempts[start.attemptId]!.createdSeq,
  );
  expect(store.workspace(runId, start.attemptId, workspace.path)).toBe(true);
  const token = store.execution(runId, start.attemptId)!.launch_token;
  const supervisor = await Supervisor.prepare(workspace.path, token);
  const exited = supervisor.exited;
  const marker =
    phase === 'unknown' ? { ...supervisor.marker, startTime: 'unverifiable' } : supervisor.marker;
  expect(store.launch(runId, start.attemptId, marker)).toBe(true);
  if (phase === 'before-go' || phase === 'stopping') {
    supervisor.abandon();
  } else {
    supervisor.releaseGo();
    const completion = supervisor
      .run({
        executable: process.execPath,
        args: ['-e', command],
        cwd: workspace.path,
        env: workspace.env,
      })
      .then(() => supervisor.finish());
    if (phase === 'lost-tree') {
      void completion.catch(() => supervisor.abandon());
      await until(() => existsSync(join(workspace.path, 'ready')));
      supervisor.child.kill('SIGKILL');
    } else if (phase !== 'unknown' && phase !== 'live') {
      await completion;
    } else {
      void completion.catch(() => supervisor.abandon());
    }
  }
  if (phase !== 'unknown' && phase !== 'live') {
    await exited;
  }
  if (phase === 'staged') {
    expect(
      store.stageResult(runId, start.attemptId, {
        status: 'succeeded',
        outcome: 'ok',
        outputs: {},
      }),
    ).toBe(true);
  }
  if (phase === 'stopping') {
    const cancelled = advance(
      running.facts,
      { kind: 'FlowRequested', action: 'cancel', actorId: 'test', id: 'cancel' },
      meta,
    );
    store.commit({
      before: running,
      after: append(running, cancelled),
      intents: cancelled.intents,
    });
    expect(
      store.stageResult(runId, start.attemptId, {
        status: 'succeeded',
        outcome: 'ok',
        outputs: {},
      }),
    ).toBe(false);
  }
  store.close();
  owner.release();
  await connect(reopenOptions);
  return { attemptId: start.attemptId, exited, marker, workspace: workspace.path };
}

it.each(['before-go', 'raw', 'staged', 'stopping'] as const)(
  'recovers persisted %s crash evidence with one terminal report',
  async phase => {
    const runId = 'crash';
    await seedCrash(runId, phase);
    await driver.waitForIdle();
    const row = queryExecution(runId);
    expect(row.phase).toBe(
      phase === 'before-go' ? 'failed' : phase === 'stopping' ? 'stopped' : 'succeeded',
    );
    if (phase === 'before-go') {
      expect(row.external_effect_state).toBe('unknown');
    }
    if (phase === 'stopping') {
      expect(row.stop_fence).toBe(1);
      expect((await inspect(runId)).run.status).toBe('cancelled');
    }
    const head = (await inspect(runId)).headEventSeq;
    driver.close();
    await connect();
    await driver.waitForIdle();
    expect((await inspect(runId)).headEventSeq).toBe(head);
  },
);

it('reconnects to an orphaned live supervisor without automatically re-launching', async () => {
  const seeded = await seedCrash('live', 'live');
  expect(queryExecution('live').phase).toBe('launched');
  await seeded.exited;
  await driver.waitForIdle();
  expect(queryExecution('live').phase).toBe('succeeded');
});

it('waits only for released terminal proof and still requires the group to disappear', async () => {
  const { groupStopped, waitForGroupStopped } = await import('../src/execution/supervisor.js');
  const { FileLock } = await import('../src/storage/owner-lock.js');
  const workspace = join(directory, 'teardown-fixture');
  mkdirSync(workspace);
  // Hold the process group alive until the test permits exit, independently of
  // host scheduling. The fixture models the interval after sentinel release.
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));",
    ],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  const exited = once(child, 'exit');
  child.stdin.on('error', () => {});
  try {
    await once(child, 'spawn');
    const pid = child.pid!;
    const marker = {
      pid,
      pgid: pid,
      startTime: execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
      }).trim(),
      lockPath: join(workspace, '.adf-supervisor.lock'),
      launchToken: 'teardown-fixture',
    };
    writeFileSync(marker.lockPath, JSON.stringify({ pid, launchToken: marker.launchToken }));
    const proofPath = join(workspace, '.adf-supervisor-proof.json');
    const writeProof = (state: string, launchToken = marker.launchToken) =>
      writeFileSync(proofPath, JSON.stringify({ state, launchToken }));

    writeProof('stopped');
    const held = FileLock.tryAcquire(marker.lockPath, false)!;
    try {
      expect(await waitForGroupStopped(marker)).toBe(false);
    } finally {
      held.release();
    }
    for (const state of ['active', 'running']) {
      writeProof(state);
      expect(await waitForGroupStopped(marker)).toBe(false);
    }
    writeProof('stopped', 'different-token');
    expect(await waitForGroupStopped(marker)).toBe(false);
    writeProof('stopped');
    expect(await waitForGroupStopped({ ...marker, startTime: 'unverifiable' })).toBe(false);

    // Even a matching terminal proof cannot excuse a surviving process group.
    writeProof('unreleased');
    expect(groupStopped(marker)).toBe(false);
    expect(await waitForGroupStopped(marker)).toBe(false);
    expect(child.exitCode).toBeNull();

    writeProof('stopped');
    const stopped = waitForGroupStopped(marker);
    child.stdin.end();
    expect(await stopped).toBe(true);
    expect(groupStopped(marker)).toBe(true);
    expect(await exited).toStrictEqual([0, null]);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}, 15000);

it('settles terminal supervisor teardown on the cancel path without requiring another recovery', async () => {
  const { groupStopped, stopSupervisor } = await import('../src/execution/supervisor.js');
  const workspace = join(directory, 'cancel-teardown-fixture');
  mkdirSync(workspace);
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 100));",
    ],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  const exited = once(child, 'exit');
  child.stdin.on('error', () => {});
  try {
    await once(child, 'spawn');
    const pid = child.pid!;
    const marker = {
      pid,
      pgid: pid,
      startTime: execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
      }).trim(),
      lockPath: join(workspace, '.adf-supervisor.lock'),
      launchToken: 'cancel-teardown-fixture',
    };
    writeFileSync(marker.lockPath, JSON.stringify({ pid, launchToken: marker.launchToken }));
    writeFileSync(
      join(workspace, '.adf-supervisor-proof.json'),
      JSON.stringify({ state: 'stopped', launchToken: marker.launchToken }),
    );
    expect(groupStopped(marker)).toBe(false);
    const stopping = stopSupervisor(marker);
    child.stdin.end();
    expect(await stopping).toBe(true);
    expect(await exited).toStrictEqual([0, null]);
    expect(groupStopped(marker)).toBe(true);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}, 15000);

it('isolates uncertain process identity, permits other runs, then rechecks new stop evidence', async () => {
  const seeded = await seedCrash('uncertain', 'unknown');
  await driver.waitForIdle();
  expect(queryExecution('uncertain').phase).toBe('needs_recovery');
  const uncertain = await inspect('uncertain');
  expect(uncertain.trajectory.attempts[0]?.status).toBe('running');
  expect(Object.values(uncertain.factsSummary.writeLocks as Record<string, string>)).toContain(
    seeded.attemptId,
  );
  await create('independent', bundleFor({ route: router(undefined, 'auto') }));
  expect((await inspect('independent')).run.status).toBe('completed');
  await call('recheck_recovery', {
    runId: 'uncertain',
    attemptId: seeded.attemptId,
    actorId: 'test',
    idempotencyKey: 'still-live',
  });
  await driver.waitForIdle();
  expect(queryExecution('uncertain').phase).toBe('needs_recovery');
  await seeded.exited;
  await call('recheck_recovery', {
    runId: 'uncertain',
    attemptId: seeded.attemptId,
    actorId: 'test',
    idempotencyKey: 'recheck',
  });
  await driver.waitForIdle();
  expect(queryExecution('uncertain')).toMatchObject({
    phase: 'failed',
    external_effect_state: 'unknown',
  });
});

it('serializes two connection-scoped simultaneous fork requests with the same key', async () => {
  const workflow = bundleFor({ first: router(undefined, 'auto'), second: router() });
  await create('source', workflow);
  const checkpointId = Object.values((await inspect('source')).checkpoints).find(
    checkpoint => checkpoint.resumable,
  )!.checkpointId;
  const secondServer = new RpcServer(driver);
  await secondServer.dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'second', version: '1', language: 'typescript' },
    },
  });
  const params = {
    newRunId: 'fork',
    sourceRunId: 'source',
    checkpointId,
    draftBundle: workflow,
    idempotencyKey: 'same',
  };
  const [first, second] = await Promise.all([
    rpc('fork', params),
    secondServer.dispatch({ jsonrpc: '2.0', id: 'other', method: 'fork', params }),
  ]);
  expect(first).toMatchObject({ result: { runId: 'fork', accepted: true } });
  expect(second).toStrictEqual({ ...first, id: 'other' });
  expect(await rpc('fork', { ...params, newRunId: 'different' })).toMatchObject({
    error: { code: -32010 },
  });
  const listed = await call<{ runs: { runId: string }[] }>('inspect', {});
  expect(listed.runs.map(run => run.runId).sort()).toStrictEqual(['fork', 'source']);
});

it('keeps the entire stop fence when cancellation wins immediately after start publication', async () => {
  const workflow = bundleFor({
    tool: shell(['-e', "require('node:fs').writeFileSync('launched', 'yes')"]),
  });
  const creating = create('queued-cancel', workflow);
  const cancelling = call('cancel', {
    runId: 'queued-cancel',
    actorId: 'test',
    idempotencyKey: 'cancel',
  });
  await Promise.all([creating, cancelling]);
  await driver.waitForIdle();
  const row = queryExecution('queued-cancel');
  expect(row).toMatchObject({ phase: 'stopped', stop_fence: 1, supervisor_marker: null });
  if (row.workspace_path) {
    expect(existsSync(join(String(row.workspace_path), 'launched'))).toBe(false);
  }
});

it('[os-candidate] applies a real OS write boundary to candidate commands, not merely read-only file modes', () => {
  const { pathname } = new URL('../dist/candidate-runner', import.meta.url);
  const build = join(driver.blobs.dataDir, 'sandbox-build');
  const handoff = join(driver.blobs.dataDir, 'protected.json');
  mkdirSync(build);
  mkdirSync(join(build, '.tmp'));
  writeFileSync(handoff, 'protected');
  execFileSync(
    pathname,
    [
      '/bin/sh',
      '-c',
      'printf allowed > inside && ! (printf changed > "$1") 2>/dev/null',
      'fixture',
      handoff,
    ],
    {
      env: { PATH: '/usr/bin:/bin', ADF_CANDIDATE_BUILD_DIR: build },
    },
  );
  expect(readFileSync(join(build, 'inside'), 'utf8')).toBe('allowed');
  expect(readFileSync(handoff, 'utf8')).toBe('protected');
});

it('[os-candidate] protects the verifier inputs and results in the strict candidate boundary', async () => {
  const { pathname } = new URL('../dist/candidate-runner', import.meta.url);
  const build = join(driver.blobs.dataDir, 'strict-build');
  const privateInput = join(driver.blobs.dataDir, 'fixture-private-input');
  const protectedResult = join(driver.blobs.dataDir, 'fixture-protected-result');
  mkdirSync(build);
  mkdirSync(join(build, '.tmp'));
  writeFileSync(privateInput, 'synthetic input');
  writeFileSync(protectedResult, 'trusted result');
  execFileSync(
    pathname,
    [
      '/bin/sh',
      '-c',
      'printf allowed > inside && ! cat "$1" && ! (printf changed > "$2")',
      'fixture',
      privateInput,
      protectedResult,
    ],
    {
      env: {
        ADF_CANDIDATE_BUILD_DIR: build,
        ADF_CANDIDATE_STRICT_READ: '1',
        ADF_DEBUG_TEST: 'synthetic',
      },
    },
  );
  expect(readFileSync(join(build, 'inside'), 'utf8')).toBe('allowed');
  expect(readFileSync(privateInput, 'utf8')).toBe('synthetic input');
  expect(readFileSync(protectedResult, 'utf8')).toBe('trusted result');
  // Confirm that the same real strict boundary supports a trusted, static C++
  // compilation and link. A true/metadata-only probe would miss Xcode SDK
  // or compiler loader failures. All existing privacy/network assertions stay.
  const compilerFixture = join(build, 'compiler-check.cpp');
  const compilerBinary = join(build, 'compiler-check');
  writeFileSync(
    compilerFixture,
    '#include <iostream>\n#include <vector>\nint main() { std::vector<int> v{1, 2}; std::cout << v.size(); }\n',
  );
  const strictEnvironment = {
    ADF_CANDIDATE_BUILD_DIR: build,
    ADF_CANDIDATE_STRICT_READ: '1',
  };
  execFileSync(
    pathname,
    [testCompiler(), '-O2', '-std=c++17', compilerFixture, '-o', compilerBinary],
    { env: strictEnvironment, timeout: 15_000 },
  );
  expect(
    execFileSync(pathname, [compilerBinary], {
      env: strictEnvironment,
      encoding: 'utf8',
      timeout: 5_000,
    }),
  ).toBe('2');
  // Owned loopback listener: the candidate must not join the host network.
  const listener = createServer(socket => socket.end());
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  try {
    const port = (listener.address() as AddressInfo).port;
    const source = join(build, 'network-check.cpp');
    const binary = join(build, 'network-check');
    writeFileSync(
      source,
      [
        '#include <sys/socket.h>',
        '#include <arpa/inet.h>',
        '#include <unistd.h>',
        'int main() {',
        '  int fd = socket(AF_INET, SOCK_STREAM, 0);',
        '  if (fd < 0) return 0;',
        '  sockaddr_in target{};',
        '  target.sin_family = AF_INET;',
        '  target.sin_addr.s_addr = htonl(INADDR_LOOPBACK);',
        `  target.sin_port = htons(${port});`,
        '  int result = connect(fd, reinterpret_cast<sockaddr*>(&target), sizeof(target));',
        '  close(fd);',
        '  return result == 0 ? 1 : 0;',
        '}',
      ].join('\n'),
    );
    execFileSync(testCompiler(), [source, '-o', binary]);
    expect(spawnSync(binary, [], { timeout: 5000 }).status).toBe(1);
    execFileSync(pathname, [binary], {
      timeout: 5000,
      env: { ADF_CANDIDATE_BUILD_DIR: build, ADF_CANDIDATE_STRICT_READ: '1' },
    });
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
}, 30_000);

it('isolates inherited and explicitly configured agent credentials from shell Debug execution', async () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'host-test-value';
  try {
    driver.close();
    await connect({
      dataDir: directory,
      debugCredentials: {
        ADF_DEBUG_TEST: 'explicit-debug',
        OPENAI_API_KEY: 'fixture',
        CODEX_HOME: '/fixture',
      },
      policy: () => ({ permissionPolicy: { trustedExecution: true } }),
    });
    const script =
      "const fs = require('node:fs'); if (process.env.OPENAI_API_KEY || process.env.SSH_AUTH_SOCK || process.env.ADF_DEBUG_TEST || process.env.CODEX_HOME) process.exit(19); fs.writeFileSync('candidate.cpp', JSON.stringify({home:process.env.HOME,tmp:process.env.TMPDIR,config:process.env.XDG_CONFIG_HOME}));";
    const node = shell(['-e', script], true);
    const workflow = bundle(
      graph('debug-env', { tool: node }, [edge('tool', 'ok', 'done', true)], {
        done: { outputs: { candidate: candidatePort } },
      }),
    );
    await create('debug-env', workflow, 'debug');
    await driver.waitForIdle();
    const state = await inspect('debug-env');
    expect(state.run.status).toBe('completed');
    const paths = JSON.parse(driver.blobs.read(state.outputs!.candidate!.digest).toString());
    const workspace = String(queryExecution('debug-env').workspace_path);
    expect(paths).toStrictEqual({
      home: join(workspace, '.adf-home'),
      tmp: join(workspace, '.adf-tmp'),
      config: join(workspace, '.adf-config'),
    });
  } finally {
    if (previous === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previous;
    }
  }
});

it('maps nonzero exit only when every declared output exists', async () => {
  for (const [runId, script, expected] of [
    [
      'complete',
      "require('node:fs').writeFileSync('candidate.cpp','data'); process.exit(7)",
      'succeeded',
    ],
    ['missing', 'process.exit(7)', 'failed'],
  ] as const) {
    const node = shell(['-e', script], true);
    const mapped = { ...node, config: { ...node.config, nonZeroExitOutcome: 'ok' } };
    await create(
      runId,
      bundle(
        graph('outputs', { tool: mapped }, [edge('tool', 'ok', 'done', true)], {
          done: { outputs: { candidate: candidatePort } },
        }),
      ),
    );
    await driver.waitForIdle();
    expect(queryExecution(runId).phase).toBe(expected);
  }
});

it('stops a timed-out process group before reporting failure', async () => {
  driver.close();
  await connect({ dataDir: directory, stopGraceMs: 100 });
  const node = shell(['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{},20)"]);
  await create(
    'timeout',
    bundleFor({ tool: { ...node, config: { ...node.config, timeoutMs: 150 } } }),
  );
  await driver.waitForIdle();
  expect(queryExecution('timeout')).toMatchObject({
    phase: 'failed',
    external_effect_state: 'unknown',
  });
  expect((await inspect('timeout')).factsSummary.writeLocks).toStrictEqual({});
});

it.each(['before-go', 'staged', 'prelaunch'] as const)(
  'survives actual SIGKILL at durable %s boundary',
  async boundary => {
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    driver.close();
    const fixture = fileURLToPath(new URL('./fixtures/crash-at-boundary.mjs', import.meta.url));
    const child = spawn(process.execPath, [fixture, directory, boundary], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => {
      stderr += String(chunk);
    });
    const signal = await new Promise<string | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (_, signal) => resolve(signal));
    });
    expect(signal, stderr).toBe('SIGKILL');
    await connect();
    await driver.waitForIdle();
    const row = queryExecution('crash-process');
    if (boundary === 'staged') {
      expect(row.phase).toBe('succeeded');
      const state = await inspect('crash-process');
      expect(driver.blobs.read(state.outputs!.output!.digest).toString()).toBe('durable result');
    } else if (boundary === 'prelaunch') {
      expect(row).toMatchObject({ phase: 'failed', pgid: null, supervisor_marker: null });
      expect(JSON.parse(String(row.staged_result_json)).error).toContain('placeholder');
      expect((await inspect('crash-process')).factsSummary.writeLocks).toStrictEqual({});
    } else {
      expect(row).toMatchObject({ phase: 'failed', external_effect_state: 'unknown' });
      expect(existsSync(join(String(row.workspace_path), 'output'))).toBe(false);
    }
  },
  10000,
);

it('does not turn a raw successful process exit into success without a collector', async () => {
  const { PluginRegistry, shellExecPlugin, routerPlugin } = await import('../src/index.js');
  const { collectResult: _collector, ...withoutCollector } = shellExecPlugin;
  await seedCrash('no-collector', 'raw', {
    dataDir: directory,
    registry: new PluginRegistry([routerPlugin, withoutCollector]),
  });
  await driver.waitForIdle();
  expect(queryExecution('no-collector')).toMatchObject({
    phase: 'failed',
    external_effect_state: 'unknown',
  });
});

it('retains stop proof until a descendant in a different group has finished writing', async () => {
  const childScript = "setTimeout(() => require('node:fs').writeFileSync('late', 'done'), 650)";
  const parentScript = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], {detached:true,stdio:'ignore'}).unref(); require('node:fs').writeFileSync('ready','ready'); setTimeout(() => {},150);`;
  await create('tree', bundleFor({ tool: shell(['-e', parentScript]) }));
  await until(() => {
    const row = queryExecution('tree');
    return !!row.workspace_path && existsSync(join(String(row.workspace_path), 'ready'));
  });
  await delay(250);
  expect(queryExecution('tree').phase).toBe('launched');
  expect(
    Object.keys((await inspect('tree')).factsSummary.writeLocks as Record<string, string>),
  ).not.toHaveLength(0);
  await driver.waitForIdle();
  const row = queryExecution('tree');
  expect(row.phase).toBe('succeeded');
  expect(readFileSync(join(String(row.workspace_path), 'late'), 'utf8')).toBe('done');
});

it('strong-stops tracked descendants in a different group before releasing scope', async () => {
  const childScript =
    "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync('ready','yes'); setInterval(()=>require('node:fs').appendFileSync('writes','x'),25)";
  const parentScript = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], {detached:true,stdio:'ignore'}).unref(); setTimeout(()=>{},400);`;
  driver.close();
  await connect({ dataDir: directory, stopGraceMs: 100 });
  await create('tree-stop', bundleFor({ tool: shell(['-e', parentScript]) }));
  await until(() => existsSync(join(String(queryExecution('tree-stop').workspace_path), 'ready')));
  await delay(100);
  await call('cancel', { runId: 'tree-stop', actorId: 'test', idempotencyKey: 'stop' });
  await driver.waitForIdle();
  const row = queryExecution('tree-stop');
  expect(row.phase).toBe('stopped');
  const file = join(String(row.workspace_path), 'writes');
  const saved = readFileSync(file, 'utf8');
  await delay(100);
  expect(readFileSync(file, 'utf8')).toBe(saved);
  expect((await inspect('tree-stop')).factsSummary.writeLocks).toStrictEqual({});
});

it('allows two sequential managed commands in the same supervisor session', async () => {
  const { PluginRegistry, shellExecPlugin } = await import('../src/index.js');
  const plugin = {
    ...shellExecPlugin,
    async execute(
      _envelope: Parameters<typeof shellExecPlugin.execute>[0],
      caps: Parameters<typeof shellExecPlugin.execute>[1],
    ) {
      const results = [];
      for (const command of ['/usr/bin/true', '/usr/bin/true']) {
        results.push((await caps.runManagedProcess({ executable: command, args: [] })).exitCode);
      }
      expect(results).toStrictEqual([0, 0]);
      return { status: 'succeeded' as const, outcome: 'ok', outputs: {} };
    },
  };
  driver.close();
  await connect({ dataDir: directory, registry: new PluginRegistry([plugin]) });
  await create('multi', bundleFor({ tool: shell([]) }));
  await driver.waitForIdle();
  const row = queryExecution('multi');
  expect(row.phase).toBe('succeeded');
  expect(existsSync(join(String(row.workspace_path), '.adf-stdout-1'))).toBe(true);
});

it('converts invalid producer attribution and other Kernel output rejection to failed', async () => {
  const { PluginRegistry, shellExecPlugin } = await import('../src/index.js');
  const plugin = {
    ...shellExecPlugin,
    async execute(
      _envelope: Parameters<typeof shellExecPlugin.execute>[0],
      caps: Parameters<typeof shellExecPlugin.execute>[1],
    ) {
      const stored = await caps.putBlobBytes(Buffer.from('bad attribution'));
      return {
        status: 'succeeded' as const,
        outcome: 'ok',
        outputs: {
          candidate: {
            ...caps.allocateArtifactPointer('candidate', stored.digest),
            kind: 'file' as const,
            producerAttemptId: 'different-attempt',
            parents: [],
          },
        },
      };
    },
  };
  driver.close();
  await connect({ dataDir: directory, registry: new PluginRegistry([plugin]) });
  const workflow = bundle(
    graph('output', { tool: shell([], true) }, [edge('tool', 'ok', 'done', true)], {
      done: { outputs: { candidate: candidatePort } },
    }),
  );
  await create('bad-producer', workflow);
  await driver.waitForIdle();
  expect(queryExecution('bad-producer').phase).toBe('failed');
  const state = await inspect('bad-producer');
  expect(state.factsSummary.writeLocks).toStrictEqual({});
  await call('retry_step', {
    runId: 'bad-producer',
    actorId: 'test',
    idempotencyKey: 'retry',
    targetActivationId: state.waitingReasons[0]!.activationId,
    failedAttemptId: state.trajectory.attempts[0]!.attemptId,
  });
  await driver.waitForIdle();
  expect((await inspect('bad-producer')).trajectory.attempts).toHaveLength(2);
});

function externalEvaluation(digest: string): ReturnType<typeof bundle> {
  const evaluator: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-evaluator', version: 1 },
    activationMode: 'auto',
    inputs: { candidate: { ...candidatePort, required: true } },
    outputs: { report: reportPort },
    outcomes: ['ok'],
    writeScope: 'repo',
    config: {
      candidatePort: 'candidate',
      reportOutputPort: 'report',
      evalSpecDigest: digest,
      passOutcome: 'ok',
      failOutcome: 'ok',
    },
  };
  return bundle(
    graph(
      'external',
      { eval: evaluator },
      [edge('eval', 'ok', 'done', true)],
      { done: { outputs: { report: reportPort } } },
      { candidate: candidatePort },
    ),
  );
}

async function baselineCandidate(verified: boolean): Promise<ArtifactRef> {
  const stored = await driver.blobs.putBytes(
    Buffer.from('#include <iostream>\nint main(){std::cout << 42 << " " << 1;}'),
  );
  return {
    id: 'baseline',
    version: 1,
    digest: stored.digest,
    kind: 'file',
    producerAttemptId: null,
    parents: [],
    ...(verified
      ? {
          meta: {
            baselineProvenance: { source: 'test fixture', verified: true },
            generatorEnvelopeDigest: 'baseline-envelope',
          },
        }
      : {}),
  };
}

it('accepts only structurally verified external baseline attribution without executing candidate code', async () => {
  driver.close();
  const verifier = 'synthetic baseline attribution fixture';
  registerNumericVerifier(verifier, { constantScore: 1, alwaysPass: true });
  await connect({
    dataDir: directory,
    registry: offlineEvaluationRegistry(),
    policy: () => ({ permissionPolicy: { trustedExecution: true } }),
  });
  const manifest = await putManifest(verifier);
  for (const verified of [true, false]) {
    const runId = verified ? 'baseline-verified' : 'baseline-missing';
    await create(runId, externalEvaluation(manifest), 'debug', {
      candidate: await baselineCandidate(verified),
    });
    await driver.waitForIdle();
    expect(queryExecution(runId).phase).toBe(verified ? 'succeeded' : 'failed');
    if (verified) {
      expect((await inspect(runId)).outputs?.report?.evalReport?.generatorEnvelopeDigest).toBe(
        'baseline-envelope',
      );
    }
  }
});

it('[os-candidate] hides actual Debug credentials from verifier and candidate processes', async () => {
  driver.close();
  await connect({
    dataDir: directory,
    debugCredentials: {
      codex: { ADF_DEBUG_TEST: 'synthetic', OPENAI_API_KEY: 'fixture', CODEX_HOME: '/fixture' },
      agy: { AGY_HOME: '/fixture', GEMINI_API_KEY: 'fixture' },
    },
    policy: () => ({ permissionPolicy: { trustedExecution: true } }),
  });
  const verifier = `import json, os, subprocess, sys, pathlib
assert not any(name in os.environ for name in ('ADF_DEBUG_TEST', 'OPENAI_API_KEY', 'CODEX_HOME', 'AGY_HOME', 'GEMINI_API_KEY'))
candidate_env = subprocess.check_output([os.environ['ADF_CANDIDATE_RUNNER'], '/usr/bin/env']).decode()
assert 'ADF_DEBUG_TEST=' not in candidate_env
pathlib.Path(sys.argv[4]).write_text(json.dumps({'hardGatePassed': True, 'metrics': {'score': 1}}))
`;
  const digest = await putManifest(verifier);
  for (const verified of [true, false]) {
    const runId = verified ? 'baseline-verified' : 'baseline-missing';
    await create(runId, externalEvaluation(digest), 'debug', {
      candidate: await baselineCandidate(verified),
    });
    await driver.waitForIdle();
    expect(queryExecution(runId).phase).toBe(verified ? 'succeeded' : 'failed');
    if (verified) {
      expect((await inspect(runId)).outputs?.report?.evalReport?.generatorEnvelopeDigest).toBe(
        'baseline-envelope',
      );
    }
  }
});

it('rejects empty toolchain facts before accepting evaluation', async () => {
  const invalid = await putManifest(goldenVerifier, {});
  expect(
    await rpc('run', {
      runId: 'empty-toolchain',
      bundle: externalEvaluation(invalid),
      runMode: 'production',
      parameters: {},
      entryArtifacts: { candidate: await baselineCandidate(true) },
      idempotencyKey: 'empty',
    }),
  ).toMatchObject({ error: { code: -32022 } });
});

it('[os-candidate] classifies an unavailable compiler as infrastructure failure', async () => {
  const digest = await putManifest(
    goldenVerifier.replace(testCompiler(), '/nonexistent/adf-test-clang'),
  );
  await create('missing-compiler', externalEvaluation(digest), 'production', {
    candidate: await baselineCandidate(true),
  });
  await driver.waitForIdle();
  expect(queryExecution('missing-compiler').phase).toBe('failed');
  expect((await inspect('missing-compiler')).outputs).toBeUndefined();
});

it('validates every entry before pinning and allows corrected same-ID creation', async () => {
  const source = join(directory, 'source');
  mkdirSync(source);
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', source, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  writeFileSync(join(source, 'file'), 'A');
  git('add', 'file');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'A');
  const commitA = git('rev-parse', 'HEAD');
  writeFileSync(join(source, 'file'), 'B');
  git('add', 'file');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'B');
  const commitB = git('rev-parse', 'HEAD');
  driver.close();
  await connect({ dataDir: directory, repositories: { repo: source } });
  const entry = (commit: string): ArtifactRef => ({
    id: 'repo',
    version: 1,
    digest: commit,
    kind: 'git-ref',
    producerAttemptId: null,
    parents: [],
    gitRef: { repoId: 'repo', baseCommit: commitA, headCommit: commit },
  });
  const file: ArtifactRef = {
    id: 'file',
    version: 1,
    digest: 'a'.repeat(64),
    kind: 'file',
    producerAttemptId: null,
    parents: [],
  };
  const workflow = bundle(
    graph(
      'root',
      { route: router() },
      [edge('route', 'pass', 'done', true), edge('route', 'reject', 'done', true)],
      { done: { outputs: {} } },
      { repo: { kind: 'git-ref' }, config: { kind: 'file' } },
    ),
  );
  const params = {
    runId: 'same',
    bundle: workflow,
    runMode: 'production',
    parameters: { route: { score: 12 } },
    entryArtifacts: { repo: entry(commitA), config: file },
    idempotencyKey: 'bad',
  };
  expect(await rpc('run', params)).toMatchObject({ error: { code: -32022 } });
  const database = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  expect(database.prepare('SELECT count(*) AS count FROM runs').get()?.count).toBe(0);
  expect(database.prepare('SELECT count(*) AS count FROM pins').get()?.count).toBe(0);
  const stored = await driver.blobs.putBytes(Buffer.from('valid config'));
  expect(
    await rpc('run', {
      ...params,
      idempotencyKey: 'corrected',
      entryArtifacts: { repo: entry(commitB), config: { ...file, digest: stored.digest } },
    }),
  ).toMatchObject({ result: { accepted: true } });
  expect(
    database
      .prepare("SELECT object_ref FROM pins WHERE object_kind='git_ref'")
      .all()
      .some(row => String(row.object_ref).endsWith(commitB)),
  ).toBe(true);
  expect(
    database
      .prepare("SELECT object_ref FROM pins WHERE object_kind='blob' AND object_ref=?")
      .get(stored.digest),
  ).toBeDefined();
  database.close();
});

it('folds Kernel invalid_outputs rejection into a staged failure rather than leaking the lock', async () => {
  const { PluginRegistry, shellExecPlugin } = await import('../src/index.js');
  const plugin = {
    ...shellExecPlugin,
    async execute(
      _envelope: Parameters<typeof shellExecPlugin.execute>[0],
      caps: Parameters<typeof shellExecPlugin.execute>[1],
    ) {
      const stored = await caps.putBlobBytes(Buffer.from('invalid lineage'));
      return {
        status: 'succeeded' as const,
        outcome: 'ok',
        outputs: {
          candidate: {
            ...caps.allocateArtifactPointer('candidate', stored.digest),
            kind: 'file' as const,
            producerAttemptId: caps.attemptId,
            parents: [{ id: '', version: 0, digest: '' }],
          },
        },
      };
    },
  };
  driver.close();
  await connect({ dataDir: directory, registry: new PluginRegistry([plugin]) });
  const workflow = bundle(
    graph('output', { tool: shell([], true) }, [edge('tool', 'ok', 'done', true)], {
      done: { outputs: { candidate: candidatePort } },
    }),
  );
  await create('bad-lineage', workflow);
  await driver.waitForIdle();
  const row = queryExecution('bad-lineage');
  expect(row.phase).toBe('failed');
  expect(JSON.parse(String(row.staged_result_json)).error).toContain('invalid_outputs');
  expect((await inspect('bad-lineage')).factsSummary.writeLocks).toStrictEqual({});
});

it('pins an output literally named config without interpreting it as a configuration field', async () => {
  const node: ExecStepNode = {
    ...shell(['-e', "require('node:fs').writeFileSync('config.txt','result')"]),
    outputs: { config: { kind: 'file' } },
    config: {
      ...shell(['-e', "require('node:fs').writeFileSync('config.txt','result')"]).config,
      outputSpecs: { config: { kind: 'file', relativePath: 'config.txt' } },
    },
  };
  const workflow = bundle(
    graph('config-output', { tool: node }, [edge('tool', 'ok', 'done', true)], {
      done: { outputs: { config: { kind: 'file' } } },
    }),
  );
  await create('config-output', workflow);
  await driver.waitForIdle();
  const ref = (await inspect('config-output')).outputs!.config!;
  const database = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    expect(
      database
        .prepare("SELECT object_ref FROM pins WHERE object_kind='blob' AND object_ref=?")
        .get(ref.digest),
    ).toBeDefined();
  } finally {
    database.close();
  }
});

it('does not accept absent original PGID as proof after the supervisor is lost with a detached descendant', async () => {
  const seeded = await seedCrash('lost-tree', 'lost-tree');
  await driver.waitForIdle();
  expect(queryExecution('lost-tree').phase).toBe('needs_recovery');
  await until(() => existsSync(join(seeded.workspace, 'late')));
  expect(readFileSync(join(seeded.workspace, 'late'), 'utf8')).toBe('done');
  await call('recheck_recovery', {
    runId: 'lost-tree',
    attemptId: seeded.attemptId,
    actorId: 'test',
    idempotencyKey: 'evidence-missing',
  });
  await driver.waitForIdle();
  expect(queryExecution('lost-tree').phase).toBe('needs_recovery');
  expect(
    Object.values((await inspect('lost-tree')).factsSummary.writeLocks as Record<string, string>),
  ).toContain(seeded.attemptId);
});

it('waits for an unobserved double-forked setsid writer via inherited sentinel pipe before releasing writeScope', async () => {
  const pythonScript = [
    'import os, time',
    'pid = os.fork()',
    'if pid == 0:',
    '    os.setsid()',
    '    pid2 = os.fork()',
    '    if pid2 == 0:',
    '        time.sleep(0.35)',
    '        with open("out.txt", "w") as f:',
    '            f.write("from-double-fork-setsid")',
    '        os._exit(0)',
    '    os._exit(0)',
    'os._exit(0)',
  ].join('\n');
  const node: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    config: {
      executable: testPython(),
      args: ['-c', pythonScript],
      outputSpecs: { candidate: { kind: 'file', relativePath: 'out.txt' } },
      successOutcome: 'ok',
    },
    inputs: {},
    outputs: { candidate: candidatePort },
    outcomes: ['ok'],
    writeScope: 'repo',
  };
  const workflow = bundle(
    graph('double-fork-setsid', { tool: node }, [edge('tool', 'ok', 'done', true)], {
      done: { outputs: { candidate: candidatePort } },
    }),
  );
  await create('double-fork-setsid', workflow);
  await driver.waitForIdle();
  const state = await inspect('double-fork-setsid');
  expect(state.run.status).toBe('completed');
  expect(state.factsSummary.writeLocks).toStrictEqual({});
  const candidate = state.outputs!.candidate!;
  expect(driver.blobs.read(candidate.digest).toString('utf8')).toBe('from-double-fork-setsid');
});

it('normalizes non-canonical failed plugin results (e.g. NaN diagnosticsRef.version) and releases writeScope', async () => {
  const { PluginRegistry, shellExecPlugin } = await import('../src/index.js');
  const plugin = {
    ...shellExecPlugin,
    async execute() {
      return {
        status: 'failed' as const,
        error: 'plugin failure with non-canonical pointer',
        diagnosticsRef: { id: 'diag', version: Number.NaN, digest: 'a'.repeat(64) },
      };
    },
  };
  driver.close();
  await connect({ dataDir: directory, registry: new PluginRegistry([plugin]) });
  const workflow = bundle(
    graph('non-canonical-fail', { tool: shell([], true) }, [edge('tool', 'ok', 'done', true)], {
      done: { outputs: { candidate: candidatePort } },
    }),
  );
  await create('non-canonical-fail', workflow);
  await driver.waitForIdle();
  const row = queryExecution('non-canonical-fail');
  expect(row.phase).toBe('failed');
  expect(row.staged_result_json).not.toBeNull();
  expect((await inspect('non-canonical-fail')).factsSummary.writeLocks).toStrictEqual({});
});

it('rejects a linked git worktree in publishGitSnapshot and supports baseCommit != headCommit after restart', async () => {
  const sourceRepo = join(directory, 'source-repo');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        GIT_AUTHOR_NAME: 'ADF',
        GIT_AUTHOR_EMAIL: 'adf@example.invalid',
        GIT_COMMITTER_NAME: 'ADF',
        GIT_COMMITTER_EMAIL: 'adf@example.invalid',
      },
    }).trim();
  mkdirSync(sourceRepo, { recursive: true });
  git(sourceRepo, 'init');
  writeFileSync(join(sourceRepo, 'file.txt'), 'v1\n');
  git(sourceRepo, 'add', 'file.txt');
  git(sourceRepo, 'commit', '-m', 'base');
  const baseCommit = git(sourceRepo, 'rev-parse', 'HEAD');
  writeFileSync(join(sourceRepo, 'file.txt'), 'v2\n');
  git(sourceRepo, 'add', 'file.txt');
  git(sourceRepo, 'commit', '-m', 'head');
  const headCommit = git(sourceRepo, 'rev-parse', 'HEAD');

  const { PluginRegistry, shellExecPlugin } = await import('../src/index.js');
  let mode: 'linked' | 'independent' = 'linked';
  const plugin = {
    ...shellExecPlugin,
    async execute(
      envelope: Parameters<typeof shellExecPlugin.execute>[0],
      caps: Parameters<typeof shellExecPlugin.execute>[1],
    ) {
      const entry = envelope.inputs[0]!.ref;
      if (mode === 'linked') {
        const linkedDir = join(caps.workspaceDir, 'linked-wt');
        git(sourceRepo, 'worktree', 'add', '--detach', linkedDir, headCommit);
        await caps.publishGitSnapshot!('app', 'linked-wt', 'snap');
      }
      await caps.materializeGitRef!(entry, 'independent-checkout');
      const ref = await caps.publishGitSnapshot!('app', 'independent-checkout', 'snap');
      return { status: 'succeeded' as const, outcome: 'ok', outputs: { snap: ref } };
    },
  };

  driver.close();
  await connect({
    dataDir: directory,
    repositories: { app: sourceRepo },
    registry: new PluginRegistry([plugin]),
  });
  const gitPort = { kind: 'git-ref' as const };
  const entryRef: ArtifactRef = {
    id: 'entry-git',
    version: 1,
    digest: computeCanonicalDigest({ repoId: 'app', baseCommit, headCommit }),
    kind: 'git-ref',
    producerAttemptId: null,
    parents: [],
    gitRef: { repoId: 'app', baseCommit, headCommit },
  };
  const step: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    config: {
      executable: '/usr/bin/true',
      args: [],
      outputSpecs: {
        snap: { kind: 'git-ref', repoId: 'app', relativePath: 'independent-checkout' },
      },
      successOutcome: 'ok',
    },
    inputs: { repo: { kind: 'git-ref', required: true } },
    outputs: { snap: gitPort },
    outcomes: ['ok'],
  };
  const workflow = bundle(
    graph(
      'git-checks',
      { step },
      [edge('step', 'ok', 'done', true)],
      { done: { outputs: { snap: gitPort } } },
      { repo: { kind: 'git-ref', required: true } },
    ),
  );

  // 1. Linked worktree must be rejected.
  await call('run', {
    idempotencyKey: 'linked-check',
    runId: 'linked-check',
    bundle: workflow,
    runMode: 'production',
    parameters: {},
    entryArtifacts: { repo: entryRef },
  });
  await driver.waitForIdle();
  expect(queryExecution('linked-check').phase).toBe('failed');
  expect(JSON.parse(String(queryExecution('linked-check').staged_result_json)).error).toContain(
    'independent checkout',
  );

  // 2. Restart WITHOUT source repo mappings and retry_step; baseCommit != headCommit must still
  // snapshot via the persisted managed repo pin and preserve baseCommit != headCommit.
  mode = 'independent';
  const failedAttemptId = queryExecution('linked-check').attempt_id as string;
  const failedActivationId = (await inspect('linked-check')).waitingReasons[0]!.activationId;
  driver.close();
  await connect({ dataDir: directory, registry: new PluginRegistry([plugin]) });
  await call('retry_step', {
    idempotencyKey: 'retry-base-diff-head',
    runId: 'linked-check',
    actorId: 'test',
    targetActivationId: failedActivationId,
    failedAttemptId,
  });
  await driver.waitForIdle();
  const state = await inspect('linked-check');
  expect(state.run.status).toBe('completed');
  expect(state.outputs!.snap!.gitRef).toStrictEqual({
    repoId: 'app',
    baseCommit,
    headCommit,
  });
});
