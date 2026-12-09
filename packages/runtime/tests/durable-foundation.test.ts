import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { advance, initRun } from '@adf/kernel';
import { RpcServer } from '@adf/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { decideRecovery, type RecoveryEvidence } from '../src/execution/recovery.js';
import {
  createWorkspace,
  requireDebugIsolation,
  workspacePath,
} from '../src/execution/workspace.js';
import { Compiler, DriverService, PluginRegistry } from '../src/index.js';
import { append } from '../src/run-state.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { GitStore } from '../src/storage/git-store.js';
import { OwnerLock } from '../src/storage/owner-lock.js';
import { SqliteStore } from '../src/storage/sqlite-store.js';
import { bundleFor, router } from './fixtures/workflow.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'adf-durable-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('holds a fixed inode exclusively and releases on SIGKILL without unlink', async () => {
  const helper = new URL('../dist/file-lock.node', import.meta.url).pathname;
  const lockPath = join(directory, 'driver.lock');
  const child = spawn(process.execPath, [
    '-e',
    `const fs = require('node:fs'); const lock = require(${JSON.stringify(helper)}); const fd = fs.openSync(${JSON.stringify(lockPath)}, 'a+'); if (!lock.tryLock(fd)) process.exit(3); process.stdout.write('ready'); setInterval(() => {}, 1000);`,
  ]);
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('exit', () => reject(new Error('Lock owner exited prematurely')));
    });
    const inode = statSync(lockPath).ino;
    expect(OwnerLock.tryAcquire(directory)).toBeUndefined();
    await new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      child.kill('SIGKILL');
    });
    const owner = OwnerLock.tryAcquire(directory)!;
    expect(owner).toBeDefined();
    expect(statSync(lockPath).ino).toBe(inode);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    owner.release();
  } finally {
    child.kill('SIGKILL');
  }
});

it('persists six tables, atomic start registration, stop fence and event replay', () => {
  const owner = OwnerLock.tryAcquire(directory)!;
  const store = new SqliteStore(owner);
  const readOnly = new DatabaseSync(join(directory, 'adf.sqlite'), { readOnly: true });
  try {
    const tables = readOnly
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map(row => row.name);
    expect(tables).toStrictEqual(['events', 'executions', 'outbox', 'pins', 'receipts', 'runs']);
    const meta = { now: '2026-12-01T00:00:00.000Z' };
    const initialized = initRun(
      {
        runId: 'persist',
        bundle: bundleFor({ route: router(undefined, 'auto') }),
        runMode: 'production',
        parameters: { route: { score: 12 } },
        entryArtifacts: {},
      },
      meta,
    );
    const first = append(null, initialized);
    store.commit({ before: null, after: first, intents: initialized.intents });
    const compile = initialized.intents.find(intent => intent.kind === 'compile')!;
    const compiler = new Compiler(new PluginRegistry(), new BlobStore(directory));
    const envelope = compiler.compile(first.facts, compile);
    const compilation = advance(
      first.facts,
      {
        id: compile.id,
        kind: 'AttemptReported',
        state: 'compiled',
        attemptId: compile.attemptId,
        compiledContext: envelope,
      },
      meta,
    );
    const second = append(first, compilation);
    store.commit({
      before: first,
      after: second,
      intents: compilation.intents,
      completed: compile,
    });
    expect(
      readOnly.prepare('SELECT phase, stop_fence, execution_kind FROM executions').get(),
    ).toMatchObject({ phase: 'queued', stop_fence: 0, execution_kind: 'in_process' });
    const start = compilation.intents.find(intent => intent.kind === 'start')!;
    const cancelled = advance(
      second.facts,
      { id: 'cancel', kind: 'FlowRequested', action: 'cancel', actorId: 'operator' },
      meta,
    );
    const third = append(second, cancelled);
    store.commit({ before: second, after: third, intents: cancelled.intents });
    expect(readOnly.prepare('SELECT phase, stop_fence FROM executions').get()).toMatchObject({
      phase: 'stopping',
      stop_fence: 1,
    });
    expect(store.claimStart(third, start)).toBe(false);
    expect(readOnly.prepare("SELECT state FROM outbox WHERE kind = 'start'").get()).toMatchObject({
      state: 'superseded',
    });
    expect(store.loadRuns().get('persist')).toStrictEqual(third);
    expect(() =>
      store.commit({ before: second, after: third, intents: cancelled.intents }),
    ).toThrow('stale_conflict');
  } finally {
    readOnly.close();
    store.close();
    owner.release();
  }
});

it('reopens committed runs and RPC receipts without re-executing the request', async () => {
  const params = {
    runId: 'persisted',
    bundle: bundleFor(),
    runMode: 'production',
    parameters: {},
    entryArtifacts: {},
    idempotencyKey: 'create',
  };
  async function connect(driver: DriverService): Promise<RpcServer> {
    const server = new RpcServer(driver);
    await server.dispatch({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: 'adf.rpc/v1',
        irVersions: ['wf.ir/v1'],
        clientInfo: { name: 'test', version: '1', language: 'typescript' },
      },
    });
    return server;
  }
  const first = new DriverService({ dataDir: directory });
  const initial = await (await connect(first)).dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'run',
    params,
  });
  first.close();
  const reopened = new DriverService({ dataDir: directory });
  try {
    await reopened.recover();
    const server = await connect(reopened);
    expect(await server.dispatch({ jsonrpc: '2.0', id: 2, method: 'run', params })).toStrictEqual({
      ...initial,
      id: 2,
    });
    expect(
      await server.dispatch({
        jsonrpc: '2.0',
        id: 3,
        method: 'run',
        params: { ...params, runId: 'other' },
      }),
    ).toMatchObject({ error: { code: -32010 } });
  } finally {
    reopened.close();
  }
});

it('pins a commit in a managed repository and recreates an independent checkout', () => {
  const source = join(directory, 'source');
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', source);
  writeFileSync(join(source, 'source.txt'), 'content');
  git('-C', source, 'add', 'source.txt');
  git(
    '-C',
    source,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'initial',
  );
  const commit = git('-C', source, 'rev-parse', 'HEAD');
  const refs = git('-C', source, 'show-ref');
  const config = readFileSync(join(source, '.git', 'config'));
  const owner = OwnerLock.tryAcquire(directory)!;
  try {
    const store = new GitStore(owner.dataDir);
    const pin = store.importPin(
      source,
      '../repo',
      commit,
      'run/../unsafe',
      'attempt:1',
      'output:port',
    );
    const checkout = join(directory, 'checkout');
    store.checkout(pin.objectRef, checkout);
    expect(readFileSync(join(checkout, 'source.txt'), 'utf8')).toBe('content');
    rmSync(checkout, { recursive: true });
    new GitStore(owner.dataDir).checkout(pin.objectRef, checkout);
    expect(git('-C', checkout, 'rev-parse', 'HEAD')).toBe(commit);
    expect(git('-C', source, 'show-ref')).toBe(refs);
    expect(readFileSync(join(source, '.git', 'config'))).toStrictEqual(config);
  } finally {
    owner.release();
  }
});

it('uses safe path encoding and rejects untrusted Debug commands', () => {
  const owner = OwnerLock.tryAcquire(directory)!;
  try {
    const workspace = createWorkspace(owner.dataDir, '../../run:unsafe', 1);
    expect(workspace.path).toBe(workspacePath(owner.dataDir, '../../run:unsafe', 1));
    expect(workspace.path).toMatch(/workspaces\/[0-9a-f]{16}\/1$/);
    expect(workspace.env).not.toHaveProperty('SSH_AUTH_SOCK');
    expect(workspace.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(() => requireDebugIsolation('debug', false)).toThrow('debug_isolation_refused');
    expect(() => createWorkspace(owner.dataDir, '../../run:unsafe', 1)).toThrow();
  } finally {
    owner.release();
  }
});

it('keeps the Linux Agent work directory separate from durable managed state', () => {
  const owner = OwnerLock.tryAcquire(directory)!;
  try {
    const workspace = createWorkspace(owner.dataDir, 'separate-control', 1, true);
    const managed = workspacePath(owner.dataDir, 'separate-control', 1);
    expect(workspace.managedPath).toBe(managed);
    expect(workspace.path).toBe(join(managed, '.adf-agent-work'));
    expect(workspace.env.HOME).toBe(join(workspace.path, '.adf-home'));
    expect(workspace.env.TMPDIR).toBe(join(workspace.path, '.adf-tmp'));
    writeFileSync(join(managed, '.adf-supervisor-proof.json'), 'host-managed');
    expect(existsSync(join(workspace.path, '.adf-supervisor-proof.json'))).toBe(false);
  } finally {
    owner.release();
  }
});

it('classifies recovery evidence by the six ordered rules', () => {
  const base: RecoveryEvidence = {
    kind: 'process_group',
    phase: 'launched',
    kernelStatus: 'running',
    stopFence: false,
    neverReleased: false,
    stopped: false,
    completeResult: false,
    verifiedSupervisor: false,
  };
  expect(decideRecovery({ ...base, phase: 'preparing', neverReleased: true })).toStrictEqual({
    priority: 1,
    action: 'recompute',
  });
  expect(
    decideRecovery({
      ...base,
      stopFence: true,
      kernelStatus: 'stopping',
      stopped: true,
      completeResult: true,
    }),
  ).toStrictEqual({ priority: 2, action: 'report_stopped' });
  expect(decideRecovery({ ...base, stopped: true, completeResult: true })).toStrictEqual({
    priority: 3,
    action: 'report_result',
  });
  expect(decideRecovery({ ...base, stopped: true })).toStrictEqual({
    priority: 4,
    action: 'report_unknown_failure',
  });
  expect(decideRecovery({ ...base, verifiedSupervisor: true })).toStrictEqual({
    priority: 5,
    action: 'supervise',
  });
  expect(decideRecovery(base)).toStrictEqual({ priority: 6, action: 'isolate' });
});

it('does not start business commands on EOF before GO', async () => {
  const { Supervisor, groupStopped } = await import('../src/execution/supervisor.js');
  const workspace = directory;
  const resultFile = join(workspace, 'business');
  const supervisor = await Supervisor.prepare(workspace, 'eof-token');
  const command = supervisor
    .run({
      executable: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(resultFile)}, 'ran')`],
      cwd: workspace,
      env: { PATH: '/usr/bin:/bin' },
    })
    .catch(() => undefined);
  supervisor.abandon();
  await command;
  await supervisor.exited;
  expect(groupStopped(supervisor.marker)).toBe(true);
  expect(() => readFileSync(resultFile)).toThrow();
});

it('does not release the supervisor lock while an inherited-group grandchild is writing', async () => {
  const { Supervisor, groupStopped, verifySupervisor } = await import(
    '../src/execution/supervisor.js'
  );
  const { setTimeout: delay } = await import('node:timers/promises');
  const workspace = directory;
  const childScript =
    "const fs = require('node:fs'); fs.writeFileSync('started', 'yes'); setTimeout(() => fs.writeFileSync('finished', 'yes'), 600);";
  const parentScript = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], {stdio:'ignore'}).unref();`;
  const supervisor = await Supervisor.prepare(workspace, 'grandchild-token');
  supervisor.releaseGo();
  const completed = supervisor
    .run({
      executable: process.execPath,
      args: ['-e', parentScript],
      cwd: workspace,
      env: { PATH: '/usr/bin:/bin' },
    })
    .then(() => supervisor.finish());
  await delay(250);
  expect(verifySupervisor(supervisor.marker)).toBe(true);
  expect(groupStopped(supervisor.marker)).toBe(false);
  expect(() => readFileSync(join(workspace, '.adf-supervisor-result.json'))).toThrow();
  await completed;
  expect(groupStopped(supervisor.marker)).toBe(true);
  expect(readFileSync(join(workspace, 'finished'), 'utf8')).toBe('yes');
  expect(
    JSON.parse(readFileSync(join(workspace, '.adf-supervisor-result.json'), 'utf8')),
  ).toMatchObject({ launchToken: 'grandchild-token', exitCode: 0 });
});

it('connects a competing client during the owner pre-listen window and forwards NDJSON', async () => {
  const { connectOwnerSocket, listenOwnerSocket, proxyStdio } = await import(
    '../src/ipc/socket-server.js'
  );
  const { PassThrough } = await import('node:stream');
  const { setTimeout: delay } = await import('node:timers/promises');
  const owner = OwnerLock.tryAcquire(directory)!;
  const driver = new DriverService({ dataDir: directory, owner });
  let listener: Awaited<ReturnType<typeof listenOwnerSocket>> | undefined;
  try {
    const connecting = connectOwnerSocket(owner.socketPath);
    await delay(80);
    expect(OwnerLock.tryAcquire(directory)).toBeUndefined();
    listener = await listenOwnerSocket(owner, driver);
    expect(statSync(owner.socketPath).mode & 0o777).toBe(0o600);
    const socket = await connecting;
    const input = new PassThrough();
    const output = new PassThrough();
    let response = '';
    output.on('data', chunk => {
      response += String(chunk);
    });
    const forwarding = proxyStdio(socket, input, output);
    input.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'initialize', params: { protocolVersion: 'adf.rpc/v1', irVersions: ['wf.ir/v1'], clientInfo: { name: 'proxy', version: '1', language: 'typescript' } } })}\n`,
    );
    await forwarding;
    expect(JSON.parse(response)).toMatchObject({
      jsonrpc: '2.0',
      id: 17,
      result: { protocolVersion: 'adf.rpc/v1', dataDir: owner.dataDir },
    });
  } finally {
    if (listener) {
      await new Promise<void>(resolve => listener!.close(() => resolve()));
    }
    driver.close();
    owner.release();
  }
});

it('allows exactly one of two simultaneous lock contenders to become the owner', async () => {
  const helper = new URL('../dist/file-lock.node', import.meta.url).pathname;
  const lockPath = join(directory, 'driver.lock');
  const script = `const fs = require('node:fs'); const native = require(${JSON.stringify(helper)}); process.stdin.once('data', () => { const fd = fs.openSync(${JSON.stringify(lockPath)}, 'a+'); const locked = native.tryLock(fd); process.stdout.write(locked ? 'winner' : 'loser'); if (locked) setInterval(() => {}, 1000); });`;
  const children = [
    spawn(process.execPath, ['-e', script]),
    spawn(process.execPath, ['-e', script]),
  ];
  try {
    const results = children.map(
      child =>
        new Promise<string>((resolve, reject) => {
          child.stdout.once('data', chunk => resolve(String(chunk)));
          child.once('error', reject);
        }),
    );
    for (const child of children) {
      child.stdin.write('start');
    }
    expect((await Promise.all(results)).sort()).toStrictEqual(['loser', 'winner']);
    expect(OwnerLock.tryAcquire(directory)).toBeUndefined();
  } finally {
    await Promise.all(
      children.map(child => {
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve();
        }
        return new Promise<void>(resolve => {
          child.once('exit', () => resolve());
          child.kill('SIGKILL');
        });
      }),
    );
  }
  const owner = OwnerLock.tryAcquire(directory)!;
  expect(owner).toBeDefined();
  owner.release();
});

it('collects Git snapshots without refreshing the checkout index when tracked mtimes change', async () => {
  const { mkdirSync, utimesSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { RuntimeAssets } = await import('../src/storage/runtime-assets.js');
  const source = join(directory, 'source');
  mkdirSync(source);
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', source, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  writeFileSync(join(source, 'file'), 'contents');
  git('add', 'file');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  const commit = git('rev-parse', 'HEAD');
  const owner = OwnerLock.tryAcquire(join(directory, 'data'))!;
  const store = new SqliteStore(owner);
  try {
    const assets = new RuntimeAssets(owner.dataDir, store, { repo: source });
    const ref = {
      id: 'entry',
      version: 1,
      digest: commit,
      kind: 'git-ref' as const,
      producerAttemptId: null,
      parents: [],
      gitRef: { repoId: 'repo', baseCommit: commit, headCommit: commit },
    };
    assets.importEntry('run', 'repo', ref);
    const checkout = join(owner.dataDir, 'checkout');
    assets.checkout(ref, checkout);
    const index = join(checkout, '.git', 'index');
    const digest = () => createHash('sha256').update(readFileSync(index)).digest('hex');
    const before = digest();
    utimesSync(join(checkout, 'file'), new Date(1000), new Date(1000));
    expect(
      assets.snapshot('run', 'attempt', 'snapshot', 'repo', checkout, commit).gitRef?.headCommit,
    ).toBe(commit);
    expect(digest()).toBe(before);
  } finally {
    store.close();
    owner.release();
  }
});

it('drains persistent-supervisor descendants on control-pipe EOF', async () => {
  const { Supervisor, groupStopped } = await import('../src/execution/supervisor.js');
  const { existsSync } = await import('node:fs');
  const { setTimeout: delay } = await import('node:timers/promises');
  const supervisor = await Supervisor.prepare(directory, 'eof-active');
  supervisor.releaseGo();
  const script =
    "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync('ready','yes'); setInterval(()=>require('node:fs').appendFileSync('writes','x'),20)";
  const command = supervisor
    .run({
      executable: process.execPath,
      args: ['-e', script],
      cwd: directory,
      env: { PATH: '/usr/bin:/bin' },
      graceMs: 100,
    })
    .catch(() => undefined);
  const deadline = performance.now() + 3000;
  try {
    while (!existsSync(join(directory, 'writes'))) {
      if (performance.now() > deadline) {
        throw new Error('command did not start');
      }
      await delay(20);
    }
    supervisor.abandon();
    await command;
    await supervisor.exited;
    expect(groupStopped(supervisor.marker)).toBe(true);
    const saved = readFileSync(join(directory, 'writes'), 'utf8');
    await delay(100);
    expect(readFileSync(join(directory, 'writes'), 'utf8')).toBe(saved);
  } finally {
    supervisor.abandon();
    await supervisor.exited;
  }
});
