import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type ArtifactRef,
  advance,
  computeCanonicalDigest,
  computeGraphDigest,
  type ExecStepNode,
  initRun,
  type LoopNode,
  type WorkflowBundle,
} from '@adf/kernel';
import {
  type InspectRunResult,
  type MutationResult,
  type PreviewResult,
  RpcServer,
} from '@adf/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bundle, edge, graph } from '../../../fixtures/templates/kernel.js';
import { Compiler } from '../src/compiler.js';
import {
  AGY_HOME,
  AGY_RESULT,
  AGY_RESULT_LIMIT,
  AGY_SCHEMA,
  AGY_SETTINGS,
  prepareAgyHome,
} from '../src/execution/agy-toolchain.js';
import { requireAgentIsolation } from '../src/execution/isolation.js';
import { Supervisor } from '../src/execution/supervisor.js';
import { createWorkspace } from '../src/execution/workspace.js';
import { DriverService, PluginRegistry } from '../src/index.js';
import { agyPlugin } from '../src/plugins/agy.js';
import { normalizeDebugCredentials } from '../src/policy.js';
import { append } from '../src/run-state.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { OwnerLock } from '../src/storage/owner-lock.js';
import { SqliteStore } from '../src/storage/sqlite-store.js';

let directory: string;
let executable: string;
let driver: DriverService;
let activeDriver: DriverService | undefined;
let server: RpcServer;
let sequence = 0;
const candidate = { kind: 'file' } as const;

function fake(body: string, version = '1.5.26'): void {
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf v >> "${directory}/probes"
  echo "${version}"
  exit 0
fi
${body}
`,
    { mode: 0o700 },
  );
}

async function connect(options: Partial<ConstructorParameters<typeof DriverService>[0]> = {}) {
  driver = new DriverService({
    dataDir: directory,
    trustedAgyExecutables: [executable],
    allowSystemCodex: false,
    stopGraceMs: 100,
    policy: () => ({ permissionPolicy: { trustedExecution: true } }),
    ...options,
  });
  activeDriver = driver;
  await driver.recover();
  server = new RpcServer(driver);
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'fake-agy', version: '1', language: 'typescript' },
  });
}

function closeDriver(): void {
  if (!activeDriver) return;
  activeDriver.close();
  activeDriver = undefined;
}

async function request(method: string, params: Record<string, unknown>) {
  return (await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params }))!;
}

async function call<Result>(method: string, params: Record<string, unknown>): Promise<Result> {
  const response = await request(method, params);
  if ('error' in response) {
    throw new Error(JSON.stringify(response.error));
  }
  return response.result as Result;
}

function node(config: Record<string, unknown> = {}): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'agy', version: 1 },
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate },
    outcomes: ['ok'],
    writeScope: 'repo',
    config: {
      executable,
      instructions: 'offline fake prompt',
      successOutcome: 'ok',
      outputSpecs: { candidate: { kind: 'file', fromResponse: true } },
      ...config,
    },
  };
}

function workflow(step = node()): WorkflowBundle {
  return bundle(
    graph(
      'agy',
      { generate: step },
      [edge('generate', 'ok', 'done', true)],
      { done: { outputs: step.outputs } },
      step.inputs,
    ),
  );
}

async function start(
  runId: string,
  spec = workflow(),
  runMode = 'production',
  entryArtifacts: Record<string, ArtifactRef> = {},
) {
  return call<MutationResult>('run', {
    runId,
    idempotencyKey: runId,
    runMode,
    bundle: spec,
    parameters: {},
    entryArtifacts,
  });
}

async function inspect(runId: string) {
  return call<InspectRunResult>('inspect', { runId });
}

async function preview(runId: string) {
  const activation = (await inspect(runId)).waitingReasons.find(
    reason => reason.code === 'awaiting_submit',
  );
  if (!activation || !('activationId' in activation)) {
    throw new Error('No explicit activation');
  }
  const result = await call<PreviewResult>('preview', {
    runId,
    mode: 'activation',
    targetActivationId: activation.activationId,
  });
  if (!('status' in result) || result.status !== 'compiled') {
    throw new Error('Preview did not compile');
  }
  return { ...result, activationId: activation.activationId };
}

function submitParams(runId: string, confirmed: Awaited<ReturnType<typeof preview>>) {
  return {
    runId,
    idempotencyKey: 'submit',
    actorId: 'test',
    targetActivationId: confirmed.activationId,
    expectedEnvelopeDigest: confirmed.envelopeDigest,
  };
}

function execution(runId: string) {
  const db = new DatabaseSync(join(driver.blobs.dataDir, 'adf.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM executions WHERE run_id = ? ORDER BY rowid DESC').get(runId)!;
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'adf-agy-')));
  executable = join(directory, 'agy');
  fake('printf \'%s\' \'{"response":"candidate"}\'');
  await connect();
});

afterEach(async () => {
  try {
    if (activeDriver) {
      try {
        await activeDriver.waitForIdle();
      } finally {
        closeDriver();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('probes only the allowlisted realpath, caches preview and requires exact confirmation', async () => {
  fake('printf ran > invoked; printf \'%s\' \'{"response":"candidate"}\'');
  const untrusted = join(directory, 'untrusted');
  writeFileSync(untrusted, `#!/bin/sh\nprintf ran > "${directory}/untrusted-called"\n`, {
    mode: 0o700,
  });
  const link = join(directory, 'link');
  symlinkSync(untrusted, link);
  await start('untrusted', workflow(node({ executable: link })));
  const activation = (await inspect('untrusted')).waitingReasons[0]!;
  expect(
    await request('preview', {
      runId: 'untrusted',
      mode: 'activation',
      targetActivationId: 'activationId' in activation ? activation.activationId : '',
    }),
  ).toMatchObject({ error: { data: { code: 'validation_failed' } } });
  expect(existsSync(join(directory, 'untrusted-called'))).toBe(false);
  expect(existsSync(join(directory, 'probes'))).toBe(false);

  await start('confirmed');
  const before = await inspect('confirmed');
  const confirmed = await preview('confirmed');
  expect(confirmed.envelope.payload.agyVersion).toBe('1.5.26');
  expect((await preview('confirmed')).envelopeDigest).toBe(confirmed.envelopeDigest);
  expect(readFileSync(join(directory, 'probes'), 'utf8')).toBe('v');
  const params = submitParams('confirmed', confirmed);
  const { expectedEnvelopeDigest: _digest, ...unconfirmed } = params;
  expect(await request('submit', { ...unconfirmed, idempotencyKey: 'unconfirmed' })).toMatchObject({
    error: { code: -32602 },
  });
  expect(
    await request('submit', {
      ...params,
      idempotencyKey: 'mismatch',
      expectedEnvelopeDigest: '0'.repeat(64),
    }),
  ).toMatchObject({
    error: { data: { code: 'stale_conflict', kernelCode: 'envelope_digest_mismatch' } },
  });
  expect(await inspect('confirmed')).toStrictEqual(before);
  expect(execution('confirmed')).toBeUndefined();
  await call('submit', params);
  await driver.waitForIdle();
  expect((await inspect('confirmed')).run.status).toBe('completed');
  expect(readFileSync(join(directory, 'probes'), 'utf8')).toBe('v');
  expect(existsSync(join(String(execution('confirmed').workspace_path), 'invoked'))).toBe(true);
});

it('invalidates the cached version when the trusted executable changes', async () => {
  await start('version');
  const confirmed = await preview('version');
  fake('printf \'%s\' \'{"response":"new"}\'', '1.5.27');
  expect(await request('submit', submitParams('version', confirmed))).toMatchObject({
    error: { data: { code: 'stale_conflict' } },
  });
  expect((await preview('version')).envelope.payload.agyVersion).toBe('1.5.27');
});

it('freezes the arguments, schema, settings and input lineage and collects >8KiB full JSON', async () => {
  fake(`printf '%s\\n' "$@" > args
test "$(cat input.txt)" = "source" || exit 3
test "$AGY_HOME" = "$HOME" || exit 4
test -z "$OPENAI_API_KEY$CODEX_HOME$GOOGLE_API_KEY$GEMINI_API_KEY" || exit 5
printf '{"response":{"candidate":"'
/usr/bin/head -c 12000 /dev/zero | /usr/bin/tr '\\000' x
printf '"}}'`);
  const source = {
    id: 'source',
    version: 1,
    digest: (await driver.blobs.putBytes(Buffer.from('source'))).digest,
  };
  const prompt = {
    id: 'prompt',
    version: 1,
    digest: (await driver.blobs.putBytes(Buffer.from('frozen prompt'))).digest,
  };
  const jsonSchema = { type: 'object', properties: { candidate: { type: 'string' } } };
  const step = {
    ...node({
      promptRef: prompt,
      memories: [prompt],
      model: 'gemini-test',
      effort: 'high',
      mode: 'plan',
      sandbox: true,
      jsonSchema,
      inputFiles: { source: 'input.txt' },
      timeoutMs: 12000,
      outputSpecs: { candidate: { kind: 'file', fromResponse: true, responseKey: 'candidate' } },
    }),
    inputs: { source: { kind: 'file' as const, required: true } },
  };
  await start('long', workflow(step), 'production', {
    source: { ...source, kind: 'file', producerAttemptId: null, parents: [] },
  });
  const confirmed = await preview('long');
  expect(confirmed.envelope.payload).toMatchObject({
    model: 'gemini-test',
    mode: 'plan',
    effort: 'high',
    sandbox: true,
    settingsDigest: computeCanonicalDigest({}),
    jsonSchemaDigest: computeCanonicalDigest(jsonSchema),
  });
  expect(confirmed.envelope.instructions).toContain('frozen prompt');
  expect(confirmed.envelope.memories).toStrictEqual([prompt]);
  await call('submit', submitParams('long', confirmed));
  await driver.waitForIdle();
  const state = await inspect('long');
  expect(state.run.status).toBe('completed');
  const output = state.outputs!.candidate!;
  expect(output.parents).toStrictEqual([source]);
  expect(output.meta).toStrictEqual({ agyVersion: '1.5.26' });
  expect(driver.blobs.read(output.digest).toString()).toBe('x'.repeat(12000));
  const workspace = String(execution('long').workspace_path);
  const args = readFileSync(join(workspace, 'args'), 'utf8');
  expect(args).toContain('--print=offline fake prompt');
  expect(args).toContain('--output-format\njson\n--disable-slash-commands');
  expect(args).toContain(`--settings\n${join(workspace, AGY_SETTINGS)}\n--print-timeout\n12s`);
  expect(args).toContain('--model\ngemini-test\n--effort\nhigh\n--mode\nplan\n--sandbox');
  expect(args).toContain(`--json-schema\n${join(workspace, AGY_SCHEMA)}`);
  expect(args).not.toContain('--add-dir');
  expect(statSync(join(workspace, AGY_RESULT)).size).toBeGreaterThan(8192);
  expect(existsSync(join(workspace, AGY_HOME))).toBe(false);
});

it.each([
  ['invalid JSON', "printf 'not json'", true],
  ['CLI failure', 'printf \'%s\' \'{"success":false,"response":"candidate"}\'', true],
  ['missing file', 'printf \'%s\' \'{"response":"done"}\'', false],
  [
    'overflow',
    "printf '{\"response\":\"'; /usr/bin/head -c 5000000 /dev/zero | /usr/bin/tr '\\000' x; printf '\"}'",
    true,
  ],
] as const)('rejects %s despite zero exit status', async (_label, body, fromResponse) => {
  fake(body);
  await start(
    'invalid',
    workflow(
      node({
        outputSpecs: {
          candidate: {
            kind: 'file',
            ...(fromResponse ? { fromResponse: true } : { relativePath: 'candidate.cpp' }),
          },
        },
      }),
    ),
  );
  await call('submit', submitParams('invalid', await preview('invalid')));
  await driver.waitForIdle();
  expect(execution('invalid').phase).toBe('failed');
  expect((await inspect('invalid')).outputs).toBeUndefined();
  expect((await inspect('invalid')).factsSummary.writeLocks).toStrictEqual({});
  expect(
    statSync(join(String(execution('invalid').workspace_path), AGY_RESULT)).size,
  ).toBeLessThanOrEqual(AGY_RESULT_LIMIT);
});

it('collects workspace candidate files and refuses reserved paths and arbitrary arguments', async () => {
  fake('printf candidate > candidate.cpp; printf \'%s\' \'{"result":"done"}\'');
  const step = node({
    outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate.cpp' } },
  });
  for (const config of [
    { ...step.config, addDir: ['/tmp'] },
    { ...step.config, settings: { arbitrary: true } },
    { ...step.config, outputSpecs: { candidate: { kind: 'file', relativePath: AGY_RESULT } } },
  ]) {
    expect(agyPlugin.validateConfig(config, { node: step })).not.toStrictEqual([]);
  }
  await start('candidate', workflow(step));
  await call('submit', submitParams('candidate', await preview('candidate')));
  await driver.waitForIdle();
  expect(
    driver.blobs.read((await inspect('candidate')).outputs!.candidate!.digest).toString(),
  ).toBe('candidate');
});

it.each([
  JSON.stringify({ response: JSON.stringify({ answer: 42 }) }),
  '{"type":"result","subtype":"success","structuredOutput":{"answer":42}}',
  '{"answer":42}',
])('publishes JSON output from the supported structured envelope %s', async raw => {
  fake(`printf '%s' '${raw}'`);
  const json = { kind: 'json' as const, schemaRef: 'answer-v1' };
  const step = {
    ...node({
      jsonSchema: { type: 'object', properties: { answer: { type: 'integer' } } },
      outputSpecs: { candidate: { ...json, fromResponse: true } },
    }),
    outputs: { candidate: json },
  };
  await start('json', workflow(step));
  await call('submit', submitParams('json', await preview('json')));
  await driver.waitForIdle();
  const output = (await inspect('json')).outputs!.candidate!;
  expect(output.kind).toBe('json');
  expect(output.schemaRef).toBe('answer-v1');
  expect(JSON.parse(driver.blobs.read(output.digest).toString())).toStrictEqual({ answer: 42 });
});

it('refuses Debug AGY without explicit AGY credentials before recording a run', async () => {
  closeDriver();
  await connect({ debugCredentials: { codex: { OPENAI_API_KEY: 'codex-only' } } });
  await expect(start('no-agy-auth', workflow(), 'debug')).rejects.toThrow(
    'debug_isolation_refused',
  );
  expect(await call('inspect', {})).toStrictEqual({ runs: [] });
  expect(existsSync(join(directory, 'probes'))).toBe(false);
});

it('prepares only AGY scoped credentials, rejecting symlinks and omitting user settings', () => {
  const home = join(directory, 'credentials');
  const workspace = join(directory, 'staged');
  mkdirSync(home);
  mkdirSync(workspace);
  writeFileSync(join(home, 'auth.json'), 'synthetic credential');
  writeFileSync(join(home, 'settings.json'), 'not copied');
  const scoped = normalizeDebugCredentials({
    codex: { OPENAI_API_KEY: 'codex-only', CODEX_HOME: home },
    agy: { AGY_HOME: home, GOOGLE_API_KEY: 'agy-only', OPENAI_API_KEY: 'invalid' },
  });
  const env = prepareAgyHome(workspace, scoped.agy!, true);
  expect(env).toStrictEqual({
    AGY_HOME: join(workspace, AGY_HOME),
    HOME: join(workspace, AGY_HOME),
    XDG_CONFIG_HOME: join(workspace, AGY_HOME),
    GOOGLE_API_KEY: 'agy-only',
  });
  expect(readFileSync(join(env.AGY_HOME!, 'auth.json'), 'utf8')).toBe('synthetic credential');
  expect(existsSync(join(env.AGY_HOME!, 'settings.json'))).toBe(false);
  rmSync(join(home, 'auth.json'));
  symlinkSync(join(home, 'settings.json'), join(home, 'auth.json'));
  const second = join(directory, 'second');
  mkdirSync(second);
  expect(() => prepareAgyHome(second, scoped.agy!, true)).toThrow(
    'AGY requires explicit debug credentials',
  );
});

it('[os-agent] runs Debug AGY with staged credentials and denied host reads and writes', async () => {
  const auth = join(directory, 'auth');
  mkdirSync(auth);
  writeFileSync(join(auth, 'auth.json'), 'agy-private');
  const secret = join(directory, 'host-secret');
  writeFileSync(secret, 'host only');
  const allowed = join(directory, 'allowed');
  mkdirSync(allowed);
  writeFileSync(join(allowed, 'readable'), 'allowed');
  // The version probe deliberately does not write to the host.
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.5.26; exit 0; fi
test -z "$OPENAI_API_KEY$CODEX_HOME" || exit 1
test "$GOOGLE_API_KEY" = agy-only || exit 2
test "$(cat "$AGY_HOME/auth.json")" = agy-private || exit 3
test "$(cat "${allowed}/readable")" = allowed || exit 4
if cat "${secret}" >/dev/null 2>&1; then exit 5; fi
if touch "${allowed}/forbidden" 2>/dev/null; then exit 6; fi
managed="$PWD"
case "$PWD" in */.adf-agent-work) managed="$(dirname "$PWD")";; esac
if cat "$managed/.adf-agy-result.json" 2>/dev/null; then exit 7; fi
if (printf invalid > "$managed/.adf-agy-result.json") 2>/dev/null; then exit 8; fi
if cat "$managed/.adf-supervisor.lock" 2>/dev/null; then exit 9; fi
test -r "$PWD/.adf-agy-settings.json" || exit 10
if (printf invalid > "$PWD/.adf-agy-settings.json") 2>/dev/null; then exit 11; fi
printf '%s' '{"response":"isolated"}'
`,
    { mode: 0o700 },
  );
  closeDriver();
  await connect({
    dataDir: join(directory, 'data'),
    allowReadRoots: [allowed],
    debugCredentials: {
      codex: { OPENAI_API_KEY: 'codex-only' },
      agy: { AGY_HOME: auth, GOOGLE_API_KEY: 'agy-only' },
    },
  });
  await start('debug', workflow(), 'debug');
  await call('submit', submitParams('debug', await preview('debug')));
  await driver.waitForIdle();
  const state = await inspect('debug');
  expect(state.run.status).toBe('completed');
  expect(driver.blobs.read(state.outputs!.candidate!.digest).toString()).toBe('isolated');
  expect(existsSync(join(allowed, 'forbidden'))).toBe(false);
  const root = String(execution('debug').workspace_path);
  const work = requireAgentIsolation() === 'bubblewrap' ? join(root, '.adf-agent-work') : root;
  expect(existsSync(join(work, AGY_HOME))).toBe(false);
  expect(JSON.parse(readFileSync(join(root, AGY_RESULT), 'utf8'))).toEqual({
    response: 'isolated',
  });
  expect(readFileSync(join(auth, 'auth.json'), 'utf8')).toBe('agy-private');
});

it('does not inject either adapter credential domain into a Debug shell runner', async () => {
  closeDriver();
  await connect({
    debugCredentials: {
      codex: { OPENAI_API_KEY: 'codex-only' },
      agy: { GOOGLE_API_KEY: 'agy-only' },
    },
  });
  const shell: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    inputs: {},
    outputs: {},
    outcomes: ['ok'],
    config: {
      executable: '/bin/sh',
      args: ['-c', 'test -z "$GOOGLE_API_KEY$AGY_HOME$OPENAI_API_KEY$CODEX_HOME"'],
      outputSpecs: {},
      successOutcome: 'ok',
    },
  };
  await start('shell', workflow(shell), 'debug');
  await driver.waitForIdle();
  expect((await inspect('shell')).run.status).toBe('completed');
});

function loopWorkflow(): WorkflowBundle {
  const body = graph('body', { generate: node() }, [edge('generate', 'ok', 'again', true)], {
    again: { outputs: { candidate } },
  });
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: {},
    carry: {},
    budget: { maxIterations: 1 },
    continueOutcomes: ['again'],
    stopOutcomes: [],
    selection: { kind: 'last_or_early_exit', outputMaps: { budget_exhausted: {} } },
  };
  return bundle(
    graph('root', { loop }, [
      edge('loop', 'budget_exhausted', 'done', true),
      edge('loop', 'aborted_exhausted', 'done', true),
    ]),
    body,
  );
}

it.each(['cancel', 'abort_iteration'])(
  'quiesces AGY descendant writers on %s',
  async method => {
    fake('(while true; do printf x >> writes; sleep 0.02; done) &\nwait');
    await start('stop', loopWorkflow());
    const frame = (await inspect('stop')).trajectory.loops[0]!.iterations[0]!.frameInstanceId;
    await call('submit', submitParams('stop', await preview('stop')));
    let path = '';
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      path = join(String(execution('stop')?.workspace_path), 'writes');
      if (existsSync(path)) {
        break;
      }
      await delay(20);
    }
    expect(existsSync(path)).toBe(true);
    await call(method, {
      runId: 'stop',
      idempotencyKey: 'stop',
      actorId: 'test',
      ...(method === 'abort_iteration' ? { expectedIterationFrameId: frame } : {}),
    });
    await driver.waitForIdle();
    expect(execution('stop')).toMatchObject({ phase: 'stopped', stop_fence: 1 });
    const bytes = readFileSync(path);
    await delay(150);
    expect(readFileSync(path)).toStrictEqual(bytes);
    expect((await inspect('stop')).factsSummary.writeLocks).toStrictEqual({});
  },
  15000,
);

async function withRecoveryStore(action: (store: SqliteStore) => Promise<void>): Promise<void> {
  const owner = OwnerLock.tryAcquire(directory)!;
  try {
    const store = new SqliteStore(owner);
    try {
      await action(store);
    } finally {
      store.close();
    }
  } finally {
    owner.release();
  }
}

async function seedRecoverableRun(store: SqliteStore): Promise<void> {
  const blobs = new BlobStore(directory);
  const compiler = new Compiler(new PluginRegistry(), blobs, undefined, undefined, [], false, [
    executable,
  ]);
  const meta = { now: '2026-12-09T00:00:00.000Z' };
  const initialized = initRun(
    {
      runId: 'recovery',
      bundle: workflow(),
      runMode: 'production',
      parameters: {},
      entryArtifacts: {},
    },
    meta,
  );
  const initial = append(null, initialized);
  store.commit({ before: null, after: initial, intents: initialized.intents });
  const activation = Object.values(initial.facts.activations)[0]!;
  const submitted = advance(
    initial.facts,
    {
      kind: 'FlowRequested',
      action: 'submit',
      targetActivationId: activation.activationId,
      actorId: 'test',
      id: 'submit',
    },
    meta,
  );
  const awaitingCompile = append(initial, submitted);
  store.commit({ before: initial, after: awaitingCompile, intents: submitted.intents });
  const compile = submitted.intents.find(intent => intent.kind === 'compile')!;
  const compiled = advance(
    awaitingCompile.facts,
    {
      kind: 'AttemptReported',
      id: compile.id,
      state: 'compiled',
      attemptId: compile.attemptId,
      compiledContext: compiler.compile(awaitingCompile.facts, compile),
    },
    meta,
  );
  const running = append(awaitingCompile, compiled);
  store.commit({
    before: awaitingCompile,
    after: running,
    intents: compiled.intents,
    completed: compile,
  });
  const start = compiled.intents.find(intent => intent.kind === 'start')!;
  expect(store.claimStart(running, start)).toBe(true);
  const workspace = createWorkspace(
    blobs.dataDir,
    'recovery',
    running.facts.attempts[start.attemptId]!.createdSeq,
  );
  expect(store.workspace('recovery', start.attemptId, workspace.path)).toBe(true);
  const supervisor = await Supervisor.prepare(
    workspace.path,
    store.execution('recovery', start.attemptId)!.launch_token,
  );
  try {
    expect(store.launch('recovery', start.attemptId, supervisor.marker)).toBe(true);
    supervisor.releaseGo();
    const result = await supervisor.run({
      executable,
      args: ['--print=offline'],
      cwd: workspace.path,
      env: workspace.env,
      stdoutPath: join(workspace.path, AGY_RESULT),
      stdoutByteLimit: AGY_RESULT_LIMIT,
    });
    expect(result.exitCode).toBe(0);
    await supervisor.finish();
  } finally {
    supervisor.abandon();
    await supervisor.exited;
  }
}

it('releases recovery resources after a fixture failure with the driver already closed', async () => {
  closeDriver();
  await expect(
    withRecoveryStore(() => Promise.reject(new Error('fixture failure'))),
  ).rejects.toThrow('fixture failure');
  const owner = OwnerLock.tryAcquire(directory);
  expect(owner).toBeDefined();
  owner?.release();
  expect(activeDriver).toBeUndefined();
  // Leave the driver closed so afterEach exercises the failure-path cleanup.
});

it('restarts from durable supervised raw stdout and collects exactly once without relaunch', async () => {
  closeDriver();
  await withRecoveryStore(seedRecoverableRun);
  await connect({ trustedAgyExecutables: [] });
  await driver.waitForIdle();
  const recovered = await inspect('recovery');
  expect(recovered.run.status).toBe('completed');
  expect(driver.blobs.read(recovered.outputs!.candidate!.digest).toString()).toBe('candidate');
  expect(readFileSync(join(directory, 'probes'), 'utf8')).toBe('v');
  closeDriver();
  await connect({ trustedAgyExecutables: [] });
  expect((await inspect('recovery')).headEventSeq).toBe(recovered.headEventSeq);
});
