import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  advance,
  applyEvents,
  canonicalJson,
  computeBundleDigest,
  computeCanonicalDigest,
  computeEnvelopeDigest,
  computeGraphDigest,
  type GraphDef,
  initFork,
  type KernelEvent,
  type Signal,
  type WorkflowBundle,
} from '@adf/kernel';
import {
  type EventsResult,
  type InspectRunResult,
  type MutationResult,
  RpcServer,
} from '@adf/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bundle, edge, graph } from '../../../fixtures/templates/kernel.js';
import { DriverService, hostPython } from '../src/index.js';
import { langGraphAdvance, langGraphFlatForkWitness } from '../src/langgraph-orchestration.js';
import {
  PARALLEL_ROUTER_IR,
  validateParallelRouterBundle,
} from '../src/langgraph-parallel-admission.js';
import { type BranchIndex, type CohortFact, cohortHash } from '../src/parallel-cohort.js';
import * as RunState from '../src/run-state.js';
import { OwnerLock } from '../src/storage/owner-lock.js';
import { SqliteStore } from '../src/storage/sqlite-store.js';
import { bundleFor, router } from './fixtures/workflow.js';

let dir: string;
let owner: DriverService | undefined;
let server: RpcServer;
let seq = 0;
beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/adf-langgraph-`);
});
afterEach(async () => {
  if (owner) {
    await owner.waitForIdle();
    owner.close();
    owner = undefined;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function request(method: string, params: Record<string, unknown>) {
  return (await server.dispatch({ jsonrpc: '2.0', id: ++seq, method, params }))!;
}

async function result<T>(method: string, params: Record<string, unknown>): Promise<T> {
  const response = await request(method, params);
  if ('error' in response) throw new Error(JSON.stringify(response.error));
  return response.result as T;
}

async function start(
  langGraphOrchestration: boolean,
  parallelRouterBridge = false,
  parallelRouterAutomatic = false,
  parallelRouterOverlap = false,
): Promise<void> {
  if (owner) {
    await owner.waitForIdle();
    owner.close();
  }
  owner = new DriverService({
    dataDir: dir,
    langGraphOrchestration,
    parallelRouterBridge,
    parallelRouterAutomatic,
    parallelRouterOverlap,
  });
  await owner.recover();
  server = new RpcServer(owner);
  await result('initialize', {
    maxFrameBytes: 4 * 1024 * 1024,
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'test', version: '1', language: 'typescript' },
  });
}

function makeBundle(graph: GraphDef): WorkflowBundle {
  const digest = computeGraphDigest(graph);
  const content = { irVersion: 'wf.ir/v1' as const, entry: digest, graphs: { [digest]: graph } };
  return { ...content, bundleDigest: computeBundleDigest(content) };
}

function decisionBundle(): WorkflowBundle {
  const prior = bundleFor({
    first: router(undefined, 'auto'),
    review: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] },
    yes: router(undefined, 'auto'),
    no: router(undefined, 'auto'),
    join: router(undefined, 'auto'),
  });
  const graph = prior.graphs[prior.entry]!;
  return makeBundle({
    ...graph,
    edges: graph.edges.map(edge => {
      const target =
        edge.from === 'review'
          ? edge.outcome === 'pass'
            ? 'yes'
            : 'no'
          : edge.from === 'yes'
            ? 'join'
            : undefined;
      return target ? { ...edge, to: { kind: 'node', nodeId: target } } : edge;
    }),
  });
}

function run(runId: string, bundle: WorkflowBundle, score = 12): Promise<MutationResult> {
  return result('run', {
    runId,
    bundle,
    runMode: 'production',
    entryArtifacts: {},
    parameters: { route: { score } },
    idempotencyKey: `create:${runId}`,
  });
}

const inspect = (runId: string) => result<InspectRunResult>('inspect', { runId });
async function readEvents(runId: string) {
  const page = await result<EventsResult>('events', { runId, afterEventSeq: 0 });
  const events = page.events.filter((event): event is KernelEvent => !('oversized' in event));
  expect(events).toHaveLength(page.events.length);
  return { ...page, events };
}

function activationEvidence(events: EventsResult) {
  return events.events.flatMap(event =>
    !('oversized' in event) && event.kind === 'ActivationUpdated' && event.status === 'completed'
      ? [{ edge: event.routedEdgeId, destination: event.routedTarget }]
      : [],
  );
}

async function decide(runId: string, outcome: 'pass' | 'reject') {
  const gate = (await inspect(runId)).openGates[0]!;
  const params = {
    runId,
    actorId: 'tester',
    idempotencyKey: 'decide-once',
    decisionId: 'decision',
    gateInstanceId: gate.gateInstanceId,
    bindingDigest: gate.bindingDigest,
    outcome,
  };
  const completion = await result<MutationResult>('decide_gate', params);
  expect(completion.status).toBe('completed');
  expect(await result('decide_gate', params)).toEqual(completion);
}

it.each(['pass', 'reject'] as const)(
  'keeps durable routing parity for gate %s and both branches reconverge once',
  async outcome => {
    const bundle = decisionBundle();
    await start(false);
    await run('legacy', bundle);
    expect((await inspect('legacy')).openGates).toHaveLength(1);

    await start(true);
    await run('native', bundle);
    const waiting = await inspect('native');
    const created = (await readEvents('native')).events[0]!;
    expect(created).toMatchObject({
      kind: 'RunInitializedLangGraphV1',
      baseline: { orchestration: 'langgraph-v1' },
    });
    const legacy = (await readEvents('legacy')).events[0]!;
    expect(legacy).not.toMatchObject({ baseline: { orchestration: 'langgraph-v1' } });

    // The owner setting is not needed to finish a run whose backend is recorded.
    await start(false);
    expect((await inspect('native')).headEventSeq).toBe(waiting.headEventSeq);
    await decide('legacy', outcome);
    await decide('native', outcome);
    const nativeEvents = await readEvents('native');
    expect(activationEvidence(nativeEvents)).toEqual(
      activationEvidence(await readEvents('legacy')),
    );
    expect(activationEvidence(nativeEvents).map(event => event.edge)).toEqual(
      outcome === 'pass'
        ? ['first-pass', 'review-pass', 'yes-pass', 'join-pass']
        : ['first-pass', 'review-reject', 'no-pass', 'join-pass'],
    );
    expect((await inspect('native')).trajectory.attempts).toHaveLength(3);
  },
);

it('forks the quiet flat checkpoint under the source engine and retains legacy fork support', async () => {
  const bundle = decisionBundle();
  await start(false);
  await run('legacy', bundle);
  await start(true);
  await run('native', bundle);
  for (const sourceRunId of ['native', 'legacy']) {
    const source = await inspect(sourceRunId);
    const checkpoint = Object.values(source.checkpoints).find(point => point.resumable)!;
    const newRunId = `${sourceRunId}-fork`;
    expect(
      await result('fork', {
        sourceRunId,
        newRunId,
        checkpointId: checkpoint.checkpointId,
        draftBundle: bundle,
        idempotencyKey: 'fork',
      }),
    ).toMatchObject({ status: 'running' });
    expect((await inspect(newRunId)).openGates).toHaveLength(1);
    expect((await readEvents(newRunId)).events[0]?.kind).toBe(
      sourceRunId === 'native' ? 'RunInitializedLangGraphForkV1' : 'RunInitialized',
    );
  }
});

it('keeps confirmed compile envelopes and explicit submission on the existing ADF runner path', async () => {
  await start(true);
  const started = await run('explicit', bundleFor());
  const targetActivationId = started.waitingReasons[0]!.activationId;
  const preview = await result<{ envelopeDigest: string }>('preview', {
    mode: 'activation',
    runId: 'explicit',
    targetActivationId,
  });
  const params = {
    runId: 'explicit',
    actorId: 'tester',
    idempotencyKey: 'submit',
    targetActivationId,
    expectedEnvelopeDigest: preview.envelopeDigest,
  };
  const completed = await result<MutationResult>('submit', params);
  expect(completed.status).toBe('completed');
  expect(await result('submit', params)).toEqual(completed);
  expect((await inspect('explicit')).trajectory.attempts[0]!.envelopeDigest).toBe(
    preview.envelopeDigest,
  );
});

it('fails closed for valid loop topologies and never initializes a second scheduler', async () => {
  await start(true);
  const runId = 'unsupported-loop';
  const body = graph('body', { work: router(undefined, 'auto') }, [
    edge('work', 'pass', 'done', true),
    edge('work', 'reject', 'done', true),
  ]);
  const root = graph(
    'root',
    {
      loop: {
        kind: 'loop',
        bodyGraphDigest: computeGraphDigest(body),
        inputMap: {},
        carry: {},
        budget: { maxIterations: 1 },
        continueOutcomes: ['done'],
        stopOutcomes: [],
        selection: { kind: 'last_or_early_exit', outputMaps: { budget_exhausted: {} } },
      },
    },
    [
      edge('loop', 'budget_exhausted', 'done', true),
      edge('loop', 'aborted_exhausted', 'done', true),
    ],
  );
  const loopBundle = bundle(root, body);
  const reply = await request('run', {
    runId,
    bundle: loopBundle,
    runMode: 'production',
    entryArtifacts: {},
    parameters: { route: { score: 12 } },
    idempotencyKey: 'unsupported-once',
  });
  expect(reply).toMatchObject({
    error: { data: { kernelCode: 'unsupported_langgraph_orchestration' } },
  });
  expect(await request('inspect', { runId })).toHaveProperty('error');
});

it('recovers an ADF outbox start after SIGKILL without changing its persisted routing backend', () => {
  const childSource = `
    import assert from 'node:assert/strict';
    import { DriverService, PluginRegistry, routerPlugin } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
    const [directory, input, mode] = process.argv.slice(1);
    const bundle = JSON.parse(input);
    const plugin = mode === 'kill' ? {
      ...routerPlugin,
      execute() { process.kill(process.pid, 'SIGKILL'); }
    } : routerPlugin;
    const driver = new DriverService({
      dataDir: directory, langGraphOrchestration: mode === 'kill', registry: new PluginRegistry([plugin]),
    });
    const context = { fits: () => true, maxFrameBytes: 4 * 1024 * 1024 };
    if (mode === 'kill') {
      await driver.handle('run', {
        runId: 'crash', bundle, runMode: 'production', entryArtifacts: {}, parameters: {route:{score:12}},
        idempotencyKey: 'run-crash',
      }, context);
      assert.fail('expected an interrupted start');
    } else {
      await driver.recover();
      await driver.waitForIdle();
      const run = await driver.handle('inspect', { runId: 'crash' }, context);
      assert.equal(run.run.status, 'completed');
      assert.equal(run.trajectory.attempts.length, 1);
      const events = await driver.handle('events', { runId: 'crash', afterEventSeq: 0 }, context);
      assert.equal(events.events[0].kind, 'RunInitializedLangGraphV1');
      assert.equal(events.events[0].baseline.orchestration, 'langgraph-v1');
      assert.equal(events.events.filter(e => e.kind === 'ActivationUpdated' && e.status === 'completed').length, 1);
      driver.close();
    }
  `;
  const invoke = (mode: string) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        childSource,
        dir,
        JSON.stringify(bundleFor({ route: router(undefined, 'auto') })),
        mode,
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
  const killed = invoke('kill');
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  const recovered = invoke('resume');
  expect(recovered.status, recovered.stderr).toBe(0);
});

it('persists native planner cohort facts and effects atomically without Driver dispatch', async () => {
  const bundle = decisionBundle();
  await start(true);
  await run('and-group', bundle);
  await owner!.waitForIdle();
  const head = (await readEvents('and-group')).events.length;
  owner!.close();
  owner = undefined;
  const manifest = {
    runId: 'and-group',
    groupId: 'group',
    workflowDigest: bundle.bundleDigest,
    inputDigests: [cohortHash('input-left'), cohortHash('input-right')] as const,
  };
  const { runId, groupId } = manifest;
  const branch = (index: BranchIndex, attempt: number, output: string | null): CohortFact => ({
    kind: 'result',
    branch: index,
    attempt,
    inputDigest: manifest.inputDigests[index],
    outputDigest: output === null ? null : cohortHash(output),
  });
  const inspectStore = async (fn: (store: SqliteStore) => Promise<void>) => {
    const lock = OwnerLock.tryAcquire(dir)!;
    const store = new SqliteStore(lock);
    try {
      await fn(store);
    } finally {
      store.close();
      lock.release();
    }
  };
  await inspectStore(async store => {
    await expect(store.openParallelCohort(manifest, head + 1)).rejects.toThrow('Stale or unfenced');
    await store.openParallelCohort(manifest, head);
    await store.openParallelCohort(manifest, head);
    await expect(
      store.openParallelCohort(
        { ...manifest, inputDigests: [cohortHash('changed'), manifest.inputDigests[1]] },
        head,
      ),
    ).rejects.toThrow('frozen');
    expect(store.parallelEvidence(runId, groupId).effects.map(e => e.kind)).toEqual([
      'branch',
      'branch',
    ]);
    await store.appendParallelFact(runId, groupId, head, 0, 'left', branch(0, 1, 'left'));
    await store.appendParallelFact(runId, groupId, head, 1, 'right-failed', branch(1, 1, null));
    await store.appendParallelFact(runId, groupId, head, 2, 'retry', {
      kind: 'retry',
      branch: 1,
      attempt: 1,
    });
    await expect(
      store.appendParallelFact(runId, groupId, head, 3, 'stale', branch(1, 1, 'right')),
    ).rejects.toThrow('Stale parallel attempt');
    expect(store.parallelEvidence(runId, groupId).effects.filter(e => e.kind === 'join')).toEqual(
      [],
    );
  });
  const database = new DatabaseSync(join(dir, 'adf.sqlite'));
  const trigger =
    "CREATE TRIGGER fail_before_join BEFORE INSERT ON parallel_effects WHEN NEW.payload_json LIKE '%join%' BEGIN SELECT RAISE(ABORT, 'failpoint before join'); END;";
  database.exec(trigger);
  await inspectStore(async store => {
    await expect(
      store.appendParallelFact(runId, groupId, head, 3, 'right', branch(1, 2, 'right')),
    ).rejects.toThrow('failpoint before join');
    expect(store.parallelEvidence(runId, groupId).factCount).toBe(3);
  });
  database.exec('DROP TRIGGER fail_before_join');
  database.close();
  await inspectStore(async store => {
    await store.appendParallelFact(runId, groupId, head, 3, 'right', branch(1, 2, 'right'));
    const proof = store.parallelEvidence(runId, groupId);
    expect(proof.factCount).toBe(4);
    expect(proof.effects.filter(e => e.kind === 'join')).toEqual([
      expect.objectContaining({
        outputs: [cohortHash('left'), cohortHash('right')],
      }),
    ]);
    expect(
      proof.effects
        .filter(e => e.kind === 'branch')
        .map(e => [e.branch, e.attempt])
        .sort(),
    ).toEqual([
      [0, 1],
      [1, 1],
      [1, 2],
    ]);
    await store.appendParallelFact(runId, groupId, head, 3, 'right', branch(1, 2, 'right'));
    await expect(
      store.appendParallelFact(runId, groupId, head, 3, 'right', branch(1, 2, 'edited')),
    ).rejects.toThrow('Conflicting parallel receipt key');
    expect(store.parallelEvidence(runId, groupId)).toEqual(proof);
  });
  await inspectStore(async store => {
    const cancelled = 'cancelled';
    await store.openParallelCohort({ ...manifest, groupId: cancelled }, head);
    await store.appendParallelFact(runId, cancelled, head, 0, 'cancel', { kind: 'cancel' });
    await expect(
      store.appendParallelFact(runId, cancelled, head, 1, 'late', branch(1, 1, 'late')),
    ).rejects.toThrow('cancelled');
    expect(store.parallelEvidence(runId, cancelled).effects.filter(e => e.kind === 'join')).toEqual(
      [],
    );

    const raced = 'raced';
    await store.openParallelCohort({ ...manifest, groupId: raced }, head);
    const outcomes = await Promise.allSettled([
      store.appendParallelFact(runId, raced, head, 0, 'a', branch(0, 1, 'left')),
      store.appendParallelFact(runId, raced, head, 0, 'b', branch(1, 1, 'right')),
    ]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(o => o.status === 'rejected')).toMatchObject({
      reason: new Error('Stale parallel cohort ordinal'),
    });
    const [key, missing] =
      outcomes[0]?.status === 'fulfilled'
        ? (['b', branch(1, 1, 'right')] as const)
        : (['a', branch(0, 1, 'left')] as const);
    await store.appendParallelFact(runId, raced, head, 1, key, missing);
    const joins = store.parallelEvidence(runId, raced).effects.filter(e => e.kind === 'join');
    expect(joins).toEqual([
      expect.objectContaining({ outputs: [cohortHash('left'), cohortHash('right')] }),
    ]);
  });
  await start(false);
  expect((await inspect(runId)).openGates).toHaveLength(1);
  expect((await readEvents(runId)).events.length).toBe(head);
});

it('validates the versioned two-router group at live Driver admission and refuses partial dispatch', async () => {
  const baseline = bundleFor({ route: router(undefined, 'auto') });
  const graph = baseline.graphs[baseline.entry]!;
  const body = {
    irVersion: PARALLEL_ROUTER_IR,
    groupId: 'verify-routes',
    join: 'all_success',
    children: [
      { key: 'left', graph },
      { key: 'right', graph },
    ],
  };
  const freeze = (content: typeof body) => ({
    ...content,
    bundleDigest: computeCanonicalDigest(content),
  });
  const normalized = validateParallelRouterBundle(freeze(body), candidate => {
    expect(candidate).toEqual(baseline);
  });
  expect(normalized.children).toEqual([baseline, baseline]);

  const errorCode = async (candidate: unknown, key: string) => {
    const response = await request('run', {
      runId: key,
      idempotencyKey: key,
      runMode: 'production',
      entryArtifacts: {},
      bundle: candidate,
      parameters: { route: { score: 12 } },
    });
    expect(response).toHaveProperty('error');
    return 'error' in response ? response.error.data : undefined;
  };
  await start(false);
  expect(await errorCode(freeze(body), 'disabled')).toMatchObject({
    kernelCode: 'parallel_router_disabled',
  });
  await start(true);
  expect(await errorCode({ ...freeze(body), groupId: 'edited' }, 'tampered')).toMatchObject({
    kernelCode: 'invalid_parallel_router_bundle',
  });
  expect(
    await errorCode(
      freeze({ ...body, children: [body.children[0]!, body.children[0]!] }),
      'duplicate',
    ),
  ).toMatchObject({ kernelCode: 'invalid_parallel_router_bundle' });
  const processNode = { ...graph.nodes.route!, runner: { id: 'shell-exec', version: 1 } };
  expect(
    await errorCode(
      freeze({
        ...body,
        children: [
          body.children[0]!,
          { key: 'right', graph: { ...graph, nodes: { route: processNode } } },
        ],
      }),
      'bad-runner',
    ),
  ).toMatchObject({ kernelCode: 'invalid_parallel_router_bundle' });
  expect(
    await errorCode(
      freeze({
        ...body,
        children: [
          body.children[0]!,
          {
            key: 'right',
            graph: { ...graph, nodes: { route: router({ invalidKey: true }, 'auto') } },
          },
        ],
      }),
      'bad-config',
    ),
  ).not.toMatchObject({ kernelCode: 'parallel_router_dispatch_unavailable' });
  expect(await errorCode(freeze(body), 'valid-but-fenced')).toMatchObject({
    kernelCode: 'parallel_router_dispatch_unavailable',
  });
  const database = new DatabaseSync(join(dir, 'adf.sqlite'), { readOnly: true });
  try {
    for (const table of ['runs', 'events', 'outbox', 'executions', 'parallel_cohorts']) {
      expect(database.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(0);
    }
  } finally {
    database.close();
  }
  const flat = await run('flat-control', baseline);
  expect(flat.status).toBe('completed');
});

it('executes two engine-stamped builtin child Runs with durable reattachment and one parent join', async () => {
  const base = bundleFor({ route: router(undefined, 'auto') });
  const graph = base.graphs[base.entry]!;
  const body = {
    irVersion: PARALLEL_ROUTER_IR,
    groupId: 'bridge-test',
    join: 'all_success',
    children: [
      { key: 'left', graph },
      { key: 'right', graph },
    ],
  };
  const candidate = { ...body, bundleDigest: computeCanonicalDigest(body) };
  const params = { route: { score: 12 } };
  await start(true);
  await expect(
    owner!.advanceParallelRouterGroup('advance', 'supplied', candidate, params),
  ).rejects.toThrow('disabled');
  await start(true, true);
  const database = new DatabaseSync(join(dir, 'adf.sqlite'));
  const rows = () => database.prepare('SELECT run_id,status FROM runs ORDER BY run_id').all();
  try {
    database.exec(
      "CREATE TRIGGER lose_report BEFORE INSERT ON parallel_facts BEGIN SELECT RAISE(ABORT, 'fault before parent receipt'); END;",
    );
    await expect(
      owner!.advanceParallelRouterGroup('advance', 'supplied', candidate, params),
    ).rejects.toThrow('fault before parent receipt');
    expect(rows().map(row => row.status)).toEqual(['running', 'completed']);
    const child = String(rows()[1]?.run_id);
    const before = await readEvents(child);
    expect(before.events[0]?.kind).toBe('RunInitializedLangGraphBridgeV1');
    expect(before.events.filter(event => event.kind === 'AttemptCreated')).toHaveLength(1);

    database.exec('DROP TRIGGER lose_report');
    await start(true, true);
    const first = await owner!.advanceParallelRouterGroup('advance', 'supplied', candidate, params);
    expect(first.status).toBe('running');
    expect(await readEvents(child)).toEqual(before);
    expect(rows()).toHaveLength(2);
    expect((await inspect(first.parentRunId)).openGates).toHaveLength(1);
    const denied = await request('cancel', {
      runId: first.parentRunId,
      actorId: 'other',
      idempotencyKey: 'other',
    });
    expect(denied).toHaveProperty('error');
    expect(
      (await owner!.advanceParallelRouterGroup('advance', 'supplied', candidate, params)).status,
    ).toBe('running');
    expect(rows().map(row => row.status)).toEqual(['running', 'completed', 'completed']);
    expect((await inspect(first.parentRunId)).openGates).toHaveLength(1);
    await start(true, true);
    const joined = await owner!.advanceParallelRouterGroup(
      'advance',
      'supplied',
      candidate,
      params,
    );
    expect(joined).toEqual({ parentRunId: first.parentRunId, status: 'completed' });
    expect(
      await owner!.advanceParallelRouterGroup('advance', 'supplied', candidate, params),
    ).toEqual(joined);
    expect(
      (await readEvents(first.parentRunId)).events.filter(
        event => event.kind === 'DecisionAccepted',
      ),
    ).toHaveLength(1);

    const other = await owner!.advanceParallelRouterGroup(
      'advance',
      'cancelled',
      candidate,
      params,
    );
    expect(
      await owner!.advanceParallelRouterGroup('cancel', 'cancelled', candidate, params),
    ).toEqual({
      parentRunId: other.parentRunId,
      status: 'cancelled',
    });
    await start(true, true);
    expect(
      (await owner!.advanceParallelRouterGroup('advance', 'cancelled', candidate, params)).status,
    ).toBe('cancelled');
    const late = await request('run', {
      runId: `${other.parentRunId}:child:1`,
      idempotencyKey: 'raw-child',
      bundle: base,
      runMode: 'production',
      entryArtifacts: {},
      parameters: params,
    });
    expect(late).toHaveProperty('error');
    expect(rows().filter(row => String(row.run_id).startsWith(other.parentRunId))).toHaveLength(2);
    // The regular ADF start is already durable but has not reached the builtin.
    database.exec(
      "CREATE TRIGGER stop_before_claim BEFORE UPDATE OF phase ON executions WHEN NEW.phase = 'preparing' BEGIN SELECT RAISE(ABORT, 'before child claim'); END;",
    );
    await expect(
      owner!.advanceParallelRouterGroup('advance', 'pending-cancel', candidate, params),
    ).rejects.toThrow('before child claim');
    database.exec('DROP TRIGGER stop_before_claim');
    const pending = await owner!.advanceParallelRouterGroup(
      'cancel',
      'pending-cancel',
      candidate,
      params,
    );
    expect(pending.status).toBe('cancelled');
    await start(true, true);
    const pendingChildren = rows().filter(row =>
      String(row.run_id).startsWith(`${pending.parentRunId}:child:`),
    );
    expect(pendingChildren).toHaveLength(1);
    expect(pendingChildren[0]?.status).toBe('cancelled');
    expect(
      (await readEvents(String(pendingChildren[0]?.run_id))).events.filter(
        event => event.kind === 'RunTerminated',
      ),
    ).toHaveLength(1);
  } finally {
    database.close();
  }
});

it('recovers an opted-in automatic group without a caller advance', async () => {
  const base = bundleFor({ route: router(undefined, 'auto') });
  const graph = base.graphs[base.entry]!;
  const body = {
    irVersion: PARALLEL_ROUTER_IR,
    groupId: 'auto-bridge',
    join: 'all_success',
    children: [
      { key: 'left', graph },
      { key: 'right', graph },
    ],
  };
  const fixture = { ...body, bundleDigest: computeCanonicalDigest(body) };
  const parameters = { route: { score: 12 } };
  await start(true, true, false);
  await expect(owner!.runParallelRouterGroup('auto', fixture, parameters)).rejects.toThrow(
    'disabled',
  );
  await start(true, true, true);
  const database = new DatabaseSync(join(dir, 'adf.sqlite'));
  const rows = () => database.prepare('SELECT run_id,status FROM runs ORDER BY run_id').all();
  try {
    database.exec(
      "CREATE TRIGGER lose_auto_report BEFORE INSERT ON parallel_facts BEGIN SELECT RAISE(ABORT, 'fault before auto receipt'); END;",
    );
    await expect(owner!.runParallelRouterGroup('auto', fixture, parameters)).rejects.toThrow(
      'fault before auto receipt',
    );
    const parent = String(rows()[0]?.run_id);
    const child = String(rows()[1]?.run_id);
    const evidence = await readEvents(child);
    database.exec('DROP TRIGGER lose_auto_report');
    await start(true, true, false);
    expect(rows().map(row => row.status)).toEqual(['running', 'completed']);
    await start(true, true, true); // recover, no caller advance
    expect(rows().map(row => row.status)).toEqual(['completed', 'completed', 'completed']);
    expect(await readEvents(child)).toEqual(evidence);
    expect(
      (await readEvents(parent)).events.filter(event => event.kind === 'DecisionAccepted'),
    ).toHaveLength(1);
    await start(true, true, true);
    expect(rows()).toHaveLength(3);
    expect(
      (await readEvents(parent)).events.filter(event => event.kind === 'DecisionAccepted'),
    ).toHaveLength(1);
    expect((await owner!.runParallelRouterGroup('fresh-auto', fixture, parameters)).status).toBe(
      'completed',
    );
    expect(rows()).toHaveLength(6);
    // Pause after both receipts, before the ordinary ADF parent gate decision.
    const first = await owner!.advanceParallelRouterGroup(
      'advance',
      'ready-cancel',
      fixture,
      parameters,
    );
    await owner!.advanceParallelRouterGroup('advance', 'ready-cancel', fixture, parameters);
    expect((await inspect(first.parentRunId)).openGates).toHaveLength(1);
    expect(
      (await owner!.advanceParallelRouterGroup('cancel', 'ready-cancel', fixture, parameters))
        .status,
    ).toBe('cancelled');
    await start(true, true, true);
    expect(
      (await owner!.advanceParallelRouterGroup('advance', 'ready-cancel', fixture, parameters))
        .status,
    ).toBe('cancelled');
    expect(
      (await readEvents(first.parentRunId)).events.filter(
        event => event.kind === 'DecisionAccepted',
      ),
    ).toHaveLength(0);
  } finally {
    database.close();
  }
});

it('admits and compiles both native branches before either ordinary ADF start is claimed', async () => {
  const input = bundleFor({ route: router(undefined, 'auto') });
  const graph = input.graphs[input.entry]!;
  const body = {
    irVersion: PARALLEL_ROUTER_IR,
    groupId: 'queue-both',
    join: 'all_success',
    children: [
      { key: 'left', graph },
      { key: 'right', graph },
    ],
  };
  const fixture = { ...body, bundleDigest: computeCanonicalDigest(body) };
  const parameters = { route: { score: 12 } };
  await start(true, true, true);
  const database = new DatabaseSync(join(dir, 'adf.sqlite'));
  const rows = (parent: string) =>
    database
      .prepare(
        'SELECT run_id, phase, stop_fence FROM executions WHERE run_id LIKE ? ORDER BY run_id',
      )
      .all(`${parent}:child:%`);
  try {
    const staged = await owner!.advanceParallelRouterGroup('stage', 'held', fixture, parameters);
    expect(staged.status).toBe('staged');
    await owner!.advanceParallelRouterGroup('stage', 'held', fixture, parameters);
    const ready = rows(staged.parentRunId);
    expect(ready.map(row => row.phase)).toEqual(['queued', 'queued']);
    expect(new Set(ready.map(row => row.run_id)).size).toBe(2);
    expect(
      database
        .prepare(
          "SELECT run_id FROM outbox WHERE kind='start' AND state='pending' AND run_id LIKE ?",
        )
        .all(`${staged.parentRunId}:child:%`),
    ).toHaveLength(2);
    expect((await inspect(staged.parentRunId)).openGates).toHaveLength(1);
    await start(true, true, true); // ordinary existing ADF recovery, both compiled starts
    expect(rows(staged.parentRunId).map(row => row.phase)).toEqual(['succeeded', 'succeeded']);
    expect((await inspect(staged.parentRunId)).openGates).toHaveLength(1);
    expect(
      (await owner!.advanceParallelRouterGroup('advance', 'held', fixture, parameters)).status,
    ).toBe('running');
    expect(
      (await owner!.advanceParallelRouterGroup('advance', 'held', fixture, parameters)).status,
    ).toBe('running');
    expect(
      (await owner!.advanceParallelRouterGroup('advance', 'held', fixture, parameters)).status,
    ).toBe('completed');
    expect(rows(staged.parentRunId)).toHaveLength(2);
    expect(
      (await readEvents(staged.parentRunId)).events.filter(
        event => event.kind === 'DecisionAccepted',
      ),
    ).toHaveLength(1);

    const cancelled = await owner!.advanceParallelRouterGroup(
      'stage',
      'held-cancel',
      fixture,
      parameters,
    );
    expect(rows(cancelled.parentRunId).map(row => row.phase)).toEqual(['queued', 'queued']);
    expect(
      (await owner!.advanceParallelRouterGroup('cancel', 'held-cancel', fixture, parameters))
        .status,
    ).toBe('cancelled');
    await start(true, true, true);
    expect(rows(cancelled.parentRunId).map(row => row.phase)).toEqual(['stopped', 'stopped']);
    expect(rows(cancelled.parentRunId).map(row => row.stop_fence)).toEqual([1, 1]);
    expect(
      (await readEvents(cancelled.parentRunId)).events.filter(
        event => event.kind === 'DecisionAccepted',
      ),
    ).toHaveLength(0);
  } finally {
    database.close();
  }
});

function overlapInput() {
  const base = bundleFor({ route: router(undefined, 'auto') });
  const graph = base.graphs[base.entry]!;
  const body = {
    irVersion: PARALLEL_ROUTER_IR,
    groupId: 'overlap-routes',
    join: 'all_success',
    children: [
      { key: 'left', graph },
      { key: 'right', graph },
    ],
  };
  return { ...body, bundleDigest: computeCanonicalDigest(body) };
}

function heldReport() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(['out-of-order', 'cancel'] as const)(
  'holds both real stock-router reports in flight: %s',
  async mode => {
    await start(true, true, true, true);
    const input = overlapInput();
    const parameters = { route: { score: 12 } };
    const arrivals = new Map<string, ReturnType<typeof heldReport>>();
    const reportIntent = RunState.reportIntent;
    const spy = vi.spyOn(RunState, 'reportIntent').mockImplementation(async (...args) => {
      const report = await reportIntent(...args);
      const [, , facts, intent] = args;
      if (intent.kind === 'start' && facts.runId.includes(':child:')) {
        const hold = heldReport();
        arrivals.set(facts.runId, hold);
        await hold.promise; // Only the test holds the actual builtin report.
      }
      return report;
    });
    const completion = owner!.runOverlappingParallelRouterGroup(mode, input, parameters);
    try {
      await vi.waitFor(() => expect(arrivals.size).toBe(2));
      const ids = [...arrivals.keys()].sort();
      const parent = ids[0]!.split(':child:')[0]!;
      const database = new DatabaseSync(join(dir, 'adf.sqlite'), { readOnly: true });
      try {
        const phases = () =>
          database
            .prepare('SELECT phase FROM executions WHERE run_id LIKE ? ORDER BY run_id')
            .all(`${parent}:child:%`)
            .map(row => row.phase);
        expect(phases()).toEqual(['preparing', 'preparing']);
        if (mode === 'out-of-order') {
          arrivals.get(ids[1]!)!.resolve();
          await vi.waitFor(() => expect(phases()).toEqual(['preparing', 'succeeded']));
          expect((await inspect(parent)).openGates).toHaveLength(1);
          arrivals.get(ids[0]!)!.resolve();
          expect((await completion).status).toBe('completed');
          expect(phases()).toEqual(['succeeded', 'succeeded']);
          expect(
            (await readEvents(parent)).events.filter(event => event.kind === 'DecisionAccepted'),
          ).toHaveLength(1);
        } else {
          expect(
            (await owner!.advanceParallelRouterGroup('cancel', mode, input, parameters)).status,
          ).toBe('cancelled');
          for (const held of arrivals.values()) held.resolve();
          expect((await completion).status).toBe('cancelled');
          expect(phases()).toEqual(['stopped', 'stopped']);
          expect(
            (await readEvents(parent)).events.filter(event => event.kind === 'DecisionAccepted'),
          ).toHaveLength(0);
        }
      } finally {
        database.close();
      }
    } finally {
      for (const held of arrivals.values()) held.resolve();
      await completion.catch(() => undefined);
      spy.mockRestore();
    }
  },
);

it('recovers both ordinary bridge claims after SIGKILL before launching either builtin', async () => {
  const child = `
    import { DriverService, hostPython } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
    import { SqliteStore } from ${JSON.stringify(new URL('../dist/storage/sqlite-store.js', import.meta.url).href)};
    const [dataDir,json] = process.argv.slice(1);
    const claim = SqliteStore.prototype.claimStart;
    let count = 0;
    SqliteStore.prototype.claimStart = function(snapshot,intent) {
      const ok = claim.call(this,snapshot,intent);
      if(ok && snapshot.facts.runId.includes(':child:') && ++count === 2) process.kill(process.pid,'SIGKILL');
      return ok;
    };
    const driver = new DriverService({dataDir,langGraphOrchestration:true,parallelRouterBridge:true,parallelRouterOverlap:true});
    await driver.runOverlappingParallelRouterGroup('killed',JSON.parse(json),{route:{score:12}});
  `;
  const fixture = overlapInput();
  const killed = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', child, dir, JSON.stringify(fixture)],
    { encoding: 'utf8', timeout: 15000 },
  );
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  const database = new DatabaseSync(join(dir, 'adf.sqlite'), { readOnly: true });
  try {
    const executions = () =>
      database.prepare('SELECT run_id,phase FROM executions ORDER BY run_id').all();
    expect(executions().map(row => row.phase)).toEqual(['preparing', 'preparing']);
    await start(true, true, true, true);
    expect(executions().map(row => row.phase)).toEqual(['succeeded', 'succeeded']);
    const result = await owner!.runOverlappingParallelRouterGroup('killed', fixture, {
      route: { score: 12 },
    });
    expect(result.status).toBe('completed');
    for (const row of executions()) {
      const events = await readEvents(String(row.run_id));
      expect(events.events.filter(event => event.kind === 'AttemptCreated')).toHaveLength(1);
    }
    expect(
      (await readEvents(result.parentRunId)).events.filter(
        event => event.kind === 'DecisionAccepted',
      ),
    ).toHaveLength(1);
  } finally {
    database.close();
  }
});

it('routes two real static Call returns and frozen artifact bindings via native frame witnesses', async () => {
  const text = { kind: 'text' as const };
  const child: GraphDef = {
    id: 'child',
    version: 1,
    inputs: { source: text },
    entryNodeId: 'approve',
    nodes: {
      approve: {
        kind: 'gate',
        inputs: { selected: { ...text, fromPort: 'source', required: true } },
        outcomes: ['pass'],
      },
    },
    outcomes: { done: { outputs: { selected: text } } },
    edges: [
      {
        id: 'child-exit',
        from: 'approve',
        outcome: 'pass',
        to: { kind: 'graph_outcome', outcome: 'done' },
      },
    ],
  };
  const childDigest = computeGraphDigest(child);
  const middle: GraphDef = {
    id: 'middle',
    version: 1,
    inputs: { source: text },
    entryNodeId: 'invoke',
    nodes: {
      invoke: {
        kind: 'call',
        graphDigest: childDigest,
        inputMap: { source: 'source' },
        outputMaps: { done: { copied: 'selected' } },
      },
    },
    outcomes: { done: { outputs: { copied: text } } },
    edges: [
      {
        id: 'middle-exit',
        from: 'invoke',
        outcome: 'done',
        to: { kind: 'graph_outcome', outcome: 'done' },
      },
    ],
  };
  const middleDigest = computeGraphDigest(middle);
  const outer: GraphDef = {
    id: 'outer',
    version: 1,
    inputs: { source: text },
    entryNodeId: 'invoke',
    nodes: {
      invoke: {
        kind: 'call',
        graphDigest: middleDigest,
        inputMap: { source: 'source' },
        outputMaps: { done: { copy: 'copied' } },
      },
      consume: {
        ...router(undefined, 'auto'),
        inputs: { approved: { ...text, fromPort: 'copy', required: true } },
      },
    },
    outcomes: { done: { outputs: { copy: text } } },
    edges: [
      {
        id: 'root-return',
        from: 'invoke',
        outcome: 'done',
        to: { kind: 'node', nodeId: 'consume' },
      },
      {
        id: 'root-pass',
        from: 'consume',
        outcome: 'pass',
        to: { kind: 'graph_outcome', outcome: 'done' },
      },
      {
        id: 'root-reject',
        from: 'consume',
        outcome: 'reject',
        to: { kind: 'graph_outcome', outcome: 'done' },
      },
    ],
  };
  const entry = computeGraphDigest(outer);
  const content = {
    irVersion: 'wf.ir/v1' as const,
    entry,
    graphs: { [entry]: outer, [middleDigest]: middle, [childDigest]: child },
  };
  const bundle = { ...content, bundleDigest: computeBundleDigest(content) };
  await start(true);
  const { digest } = await result<{ digest: string }>('blob.put', {
    contentBase64: Buffer.from('immutable review input').toString('base64'),
  });
  const artifact = {
    id: 'control',
    version: 1,
    digest,
    kind: 'text',
    producerAttemptId: null,
    parents: [],
  };
  await result('run', {
    runId: 'nested',
    bundle,
    entryArtifacts: { source: artifact },
    runMode: 'production',
    parameters: { route: { score: 12 } },
    idempotencyKey: 'call',
  });
  expect((await readEvents('nested')).events[0]?.kind).toBe('RunInitializedLangGraphCallV1');
  const gate = (await inspect('nested')).openGates[0]!;
  const database = new DatabaseSync(join(dir, 'adf.sqlite'), { readOnly: true });
  try {
    const facts = applyEvents(
      null,
      database
        .prepare("SELECT payload_json FROM events WHERE run_id='nested' ORDER BY event_seq")
        .all()
        .map(row => JSON.parse(String(row.payload_json)) as KernelEvent),
    );
    const signal: Signal = {
      id: 'probe',
      kind: 'DecisionRecorded',
      decisionId: 'probe',
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      actorId: 'volunteer',
      outcome: 'pass',
    };
    const plan = await langGraphAdvance(facts, signal);
    expect(plan.orchestrationRoutes?.map(route => route.edgeId)).toEqual([
      'child-exit',
      'middle-exit',
      'root-return',
    ]);
    expect(new Set(plan.orchestrationRoutes?.map(route => route.frameInstanceId)).size).toBe(3);
    expect(() =>
      advance(facts, signal, {
        now: '2026-01-01T00:00:00Z',
        ...plan,
        orchestrationRoutes: plan.orchestrationRoutes!.slice(0, 1),
      }),
    ).toThrow('frame witness');
    expect(() =>
      advance(facts, signal, {
        now: '2026-01-01T00:00:00Z',
        ...plan,
        orchestrationRoutes: [
          { ...plan.orchestrationRoutes![0]!, edgeId: 'root-return' },
          ...plan.orchestrationRoutes!.slice(1),
        ],
      }),
    ).toThrow('orchestration edge');
  } finally {
    database.close();
  }
  await start(false);
  await decide('nested', 'pass');
  const trace = await readEvents('nested');
  const completed = trace.events.filter(
    (event): event is Extract<KernelEvent, { kind: 'ActivationUpdated' }> =>
      event.kind === 'ActivationUpdated' && event.status === 'completed',
  );
  expect(completed.map(event => event.routedEdgeId)).toEqual([
    'child-exit',
    'middle-exit',
    'root-return',
    'root-pass',
  ]);
  expect(
    completed
      .slice(0, 3)
      .map(event => Object.values(event.producedArtifacts ?? {}).map(ref => ref.digest)),
  ).toEqual([[digest], [digest], [digest]]);
  const builtin = trace.events.find(event => event.kind === 'AttemptCreated');
  expect(builtin).toMatchObject({
    attempt: { bindings: [{ consumerPort: 'approved', ref: { digest } }] },
  });
  expect(trace.events.filter(event => event.kind === 'DecisionAccepted')).toHaveLength(1);

  await runLegacy();
  async function runLegacy() {
    await result('run', {
      runId: 'nested-legacy',
      bundle,
      entryArtifacts: { source: artifact },
      runMode: 'production',
      parameters: { route: { score: 12 } },
      idempotencyKey: 'legacy-call',
    });
    expect((await readEvents('nested-legacy')).events[0]?.kind).toBe('RunInitialized');
    await decide('nested-legacy', 'pass');
    expect(activationEvidence(await readEvents('nested-legacy'))).toEqual(
      activationEvidence(trace),
    );
  }
});

it.each([
  {
    label: 'budget-tie',
    hard: true,
    metric: 2,
    direction: 'maximize',
    target: 4,
    expected: 'budget_exhausted',
    rounds: 2,
    routerScore: 12,
    winning: 0,
  },
  {
    label: 'threshold',
    hard: true,
    metric: 2,
    direction: 'minimize',
    target: 3,
    expected: 'target_met',
    rounds: 1,
    routerScore: 12,
    winning: 0,
  },
  {
    label: 'early-stop',
    hard: true,
    metric: 2,
    direction: 'maximize',
    target: 4,
    expected: 'early_stop',
    rounds: 1,
    routerScore: 0,
    winning: 0,
  },
  {
    label: 'hard-failed',
    hard: false,
    metric: 99,
    direction: 'maximize',
    target: 4,
    expected: 'budget_exhausted',
    rounds: 2,
    routerScore: 12,
    winning: null,
  },
  {
    label: 'missing-score',
    hard: true,
    metric: null,
    direction: 'maximize',
    target: 4,
    expected: 'budget_exhausted',
    rounds: 2,
    routerScore: 12,
    winning: null,
  },
] as const)('runs bounded scoring Loop with real frozen artifacts: $label', async policy => {
  await start(true);
  const put = async (bytes: string) =>
    (
      await result<{ digest: string }>('blob.put', {
        contentBase64: Buffer.from(bytes).toString('base64'),
      })
    ).digest;
  const candidateDigest = await put('verified candidate fixture');
  const evalSpecDigest = await put('frozen score policy fixture');
  const candidatePointer = { id: 'candidate', version: 1, digest: candidateDigest };
  const evaluation = {
    candidatePointer,
    generatorEnvelopeDigest: computeCanonicalDigest('synthetic producer'),
    evaluator: {
      id: 'frozen evaluator fixture',
      version: 1,
      envelopeDigest: computeCanonicalDigest('evaluator'),
    },
    evalSpecDigest,
    hardGatePassed: policy.hard,
    metrics: policy.metric === null ? {} : { score: policy.metric },
  };
  const reportDigest = await put(canonicalJson(evaluation));
  const artifact = {
    candidate: { ...candidatePointer, kind: 'text', producerAttemptId: null, parents: [] },
    report: {
      id: 'report',
      version: 1,
      digest: reportDigest,
      kind: 'eval-report',
      producerAttemptId: null,
      parents: [candidatePointer],
      evalReport: evaluation,
    },
  };
  const pair = { candidate: { kind: 'text' as const }, report: { kind: 'eval-report' as const } };
  const body: GraphDef = {
    id: 'scoring-body',
    version: 1,
    entryNodeId: 'review',
    inputs: pair,
    nodes: {
      review: { kind: 'gate', inputs: {}, outcomes: ['pass'] },
      route: router(undefined, 'auto'),
    },
    outcomes: { again: { outputs: pair }, stop: { outputs: pair } },
    edges: [
      { id: 'review-next', from: 'review', outcome: 'pass', to: { kind: 'node', nodeId: 'route' } },
      {
        id: 'body-again',
        from: 'route',
        outcome: 'pass',
        to: { kind: 'graph_outcome', outcome: 'again' },
      },
      {
        id: 'body-stop',
        from: 'route',
        outcome: 'reject',
        to: { kind: 'graph_outcome', outcome: 'stop' },
      },
    ],
  };
  const bodyGraphDigest = computeGraphDigest(body);
  const root: GraphDef = {
    id: 'scoring-root',
    version: 1,
    entryNodeId: 'search',
    inputs: pair,
    nodes: {
      search: {
        kind: 'loop',
        bodyGraphDigest,
        inputMap: { candidate: 'candidate', report: 'report' },
        carry: {},
        budget: { maxIterations: 2 },
        continueOutcomes: ['again'],
        stopOutcomes: ['stop'],
        selection: {
          kind: 'best_evaluated',
          candidateBodyPort: 'candidate',
          reportBodyPort: 'report',
          evalSpecDigest,
          objectiveMetric: 'score',
          direction: policy.direction,
          targetThreshold: policy.target,
          bestCandidateParentPort: 'best',
          bestReportParentPort: 'bestReport',
        },
      },
      consume: {
        ...router(undefined, 'auto'),
        inputs: {
          best: { ...pair.candidate, required: true },
          bestReport: { ...pair.report, required: true },
        },
      },
    },
    outcomes: {
      done: { outputs: { best: pair.candidate, bestReport: pair.report } },
      empty: { outputs: {} },
    },
    edges: [
      {
        id: 'threshold',
        from: 'search',
        outcome: 'target_met',
        to: { kind: 'node', nodeId: 'consume' },
      },
      {
        id: 'winner',
        from: 'search',
        outcome: 'completed_with_incumbent',
        to: { kind: 'node', nodeId: 'consume' },
      },
      {
        id: 'no-winner',
        from: 'search',
        outcome: 'no_valid_candidate',
        to: { kind: 'graph_outcome', outcome: 'empty' },
      },
      {
        id: 'consume-pass',
        from: 'consume',
        outcome: 'pass',
        to: { kind: 'graph_outcome', outcome: 'done' },
      },
      {
        id: 'consume-reject',
        from: 'consume',
        outcome: 'reject',
        to: { kind: 'graph_outcome', outcome: 'done' },
      },
    ],
  };
  const entry = computeGraphDigest(root);
  const content = {
    irVersion: 'wf.ir/v1' as const,
    entry,
    graphs: { [entry]: root, [bodyGraphDigest]: body },
  };
  const bundle = { ...content, bundleDigest: computeBundleDigest(content) };
  const params = {
    runId: policy.label,
    bundle,
    entryArtifacts: artifact,
    runMode: 'production',
    parameters: { route: { score: policy.routerScore } },
    idempotencyKey: 'scoring-run',
  };
  await result('run', params);
  expect((await readEvents(policy.label)).events[0]?.kind).toBe('RunInitializedLangGraphLoopV1');
  if (policy.label === 'budget-tie') {
    const db = new DatabaseSync(join(dir, 'adf.sqlite'), { readOnly: true });
    const facts = applyEvents(
      null,
      db
        .prepare('SELECT payload_json FROM events WHERE run_id=? ORDER BY event_seq')
        .all(policy.label)
        .map(row => JSON.parse(String(row.payload_json)) as KernelEvent),
    );
    db.close();
    const gate = (await inspect(policy.label)).openGates[0]!;
    const signal: Signal = {
      id: 'probe',
      kind: 'DecisionRecorded',
      decisionId: 'probe',
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      actorId: 'probe',
      outcome: 'pass',
    };
    const now = '2026-01-01T00:00:00Z';
    const after = applyEvents(
      facts,
      advance(facts, signal, { now, ...(await langGraphAdvance(facts, signal)) }).events,
    );
    const attempt = Object.values(after.attempts)[0]!;
    const envelope = { plugin: attempt.runner, inputs: attempt.bindings, payload: {} };
    const compile: Signal = {
      id: 'compile',
      kind: 'AttemptReported',
      state: 'compiled',
      attemptId: attempt.id,
      compiledContext: { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) },
    };
    const compiled = applyEvents(
      after,
      advance(after, compile, { now, ...(await langGraphAdvance(after, compile)) }).events,
    );
    const done: Signal = {
      id: 'done',
      kind: 'AttemptReported',
      state: 'succeeded',
      attemptId: attempt.id,
      outcome: 'pass',
      outputs: {},
    };
    const plan = await langGraphAdvance(compiled, done);
    expect(plan.orchestrationLoop).toMatchObject({
      action: 'continue',
      nextIncumbentIndex: 0,
      candidateDigest,
      reportDigest,
    });
    expect(() =>
      advance(compiled, done, {
        now,
        ...plan,
        orchestrationLoop: { ...plan.orchestrationLoop!, action: 'early_stop' },
      }),
    ).toThrow('Loop control witness');
    expect(() =>
      advance(compiled, done, {
        now,
        ...plan,
        orchestrationLoop: { ...plan.orchestrationLoop!, reportDigest: 'tampered' },
      }),
    ).toThrow('Loop control witness');
  }
  for (let round = 1; round <= policy.rounds; round++) {
    const gate = (await inspect(policy.label)).openGates[0]!;
    const response = await result<MutationResult>('decide_gate', {
      runId: policy.label,
      actorId: 'loop-fixture',
      decisionId: `round:${round}`,
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      outcome: 'pass',
      idempotencyKey: `round:${round}`,
    });
    expect(response.status).toBe(round === policy.rounds ? 'completed' : 'running');
    await start(false); // persisted Loop engine, not the legacy default for a new run
  }
  const events = (await readEvents(policy.label)).events;
  expect(events.filter(event => event.kind === 'LoopIterationStarted')).toHaveLength(policy.rounds);
  expect(events.find(event => event.kind === 'LoopClosed')).toMatchObject({
    stopReason: policy.expected,
  });
  const candidates = events.filter(event => event.kind === 'LoopCandidateRecorded');
  expect(candidates.map(event => event.nextIncumbentIndex)).toEqual(
    Array(policy.rounds).fill(policy.winning),
  );
  expect(candidates.map(event => event.candidate.reportRef.digest)).toEqual(
    Array(policy.rounds).fill(reportDigest),
  );
  const consume = events.filter(
    event => event.kind === 'AttemptCreated' && event.attempt.nodeId === 'consume',
  );
  expect(consume).toHaveLength(policy.winning === null ? 0 : 1);
  if (policy.winning !== null)
    expect(consume[0]).toMatchObject({
      attempt: {
        bindings: [
          { consumerPort: 'best', ref: { digest: candidateDigest } },
          { consumerPort: 'bestReport', ref: { digest: reportDigest } },
        ],
      },
    });
  const legacy = `${policy.label}-legacy`;
  await result('run', { ...params, runId: legacy, idempotencyKey: 'legacy-score' });
  for (let round = 1; round <= policy.rounds; round++) {
    const gate = (await inspect(legacy)).openGates[0]!;
    await result('decide_gate', {
      runId: legacy,
      actorId: 'loop-fixture',
      decisionId: `round:${round}`,
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      outcome: 'pass',
      idempotencyKey: `round:${round}`,
    });
  }
  const legacyEvents = (await readEvents(legacy)).events;
  const projection = (trace: typeof events) =>
    trace.flatMap<Record<string, readonly unknown[]>>(event =>
      event.kind === 'LoopClosed'
        ? [{ [event.kind]: [event.stopReason, event.outcome] }]
        : event.kind === 'LoopCandidateRecorded'
          ? [
              {
                [event.kind]: [
                  event.nextIncumbentIndex,
                  event.candidate.objectiveScore,
                  event.candidate.reportRef.digest,
                ],
              },
            ]
          : [],
    );
  expect(projection(events)).toEqual(projection(legacyEvents));
  if (policy.label === 'budget-tie') {
    await start(true);
    const changed = {
      ...artifact,
      report: { ...artifact.report, evalReport: { ...evaluation, evalSpecDigest: 'different' } },
    };
    const wrong = await request('run', {
      ...params,
      runId: 'wrong-spec',
      idempotencyKey: 'wrong-spec',
      entryArtifacts: changed,
    });
    expect(wrong).toMatchObject({
      error: { data: { kernelCode: 'unsupported_langgraph_orchestration' } },
    });
    expect(await request('inspect', { runId: 'wrong-spec' })).toHaveProperty('error');
  }
});

it('executes exact baseline and suffix-only historical proposal without executing the source prefix again', async () => {
  await start(true);
  const base = bundleFor({ first: router(undefined, 'auto'), candidate: router() });
  const originalGraph = base.graphs[base.entry]!;
  const text = { kind: 'text' as const };
  const original = makeBundle({
    ...originalGraph,
    inputs: { frozen: text },
    nodes: {
      first: { ...router(undefined, 'auto'), inputs: { frozen: { ...text, required: true } } },
      candidate: { ...router(), inputs: { frozen: { ...text, required: true } } },
    },
    outcomes: { baseline: { outputs: {} }, proposal: { outputs: {} } },
    edges: originalGraph.edges.map(edge =>
      edge.from === 'candidate'
        ? {
            ...edge,
            to: {
              kind: 'graph_outcome',
              outcome: edge.outcome === 'pass' ? 'baseline' : 'proposal',
            },
          }
        : edge,
    ),
  });
  const graph = original.graphs[original.entry]!;
  const prefix = graph.nodes.first!;
  const suffix = graph.nodes.candidate!;
  if (prefix.kind !== 'exec' || suffix.kind !== 'exec')
    throw new Error('Fixture contains wrong node');
  const proposal = makeBundle({
    ...graph,
    nodes: {
      ...graph.nodes,
      candidate: { ...suffix, config: { ...suffix.config, rules: [], defaultOutcome: 'reject' } },
    },
  });
  const drift = makeBundle({
    ...graph,
    nodes: {
      ...graph.nodes,
      first: { ...prefix, config: { ...prefix.config, rules: [], defaultOutcome: 'reject' } },
    },
  });
  const { digest } = await result<{ digest: string }>('blob.put', {
    contentBase64: Buffer.from('same A/B input').toString('base64'),
  });
  await result('run', {
    runId: 'historical-source',
    bundle: original,
    runMode: 'production',
    parameters: { route: { score: 12 } },
    entryArtifacts: {
      frozen: {
        id: 'agreed',
        version: 1,
        digest,
        kind: 'text',
        producerAttemptId: null,
        parents: [],
      },
    },
    idempotencyKey: 'source',
  });
  const sourceBefore = await readEvents('historical-source');
  const checkpoint = Object.values((await inspect('historical-source')).checkpoints).find(
    point => point.resumable,
  )!;
  expect(checkpoint).toBeDefined();
  const sqlite = new DatabaseSync(join(dir, 'adf.sqlite'), { readOnly: true });
  const historical = sqlite
    .prepare("SELECT payload_json FROM events WHERE run_id='historical-source' ORDER BY event_seq")
    .all()
    .map(row => JSON.parse(String(row.payload_json)) as KernelEvent);
  sqlite.close();
  const witnessed = await langGraphFlatForkWitness(historical, checkpoint.checkpointId, proposal);
  const forkInput = {
    newRunId: 'dry-witness',
    sourceEvents: historical,
    checkpointId: checkpoint.checkpointId,
    draftBundle: proposal,
  };
  const timestamp = '2026-01-01T00:00:00Z';
  expect(initFork(forkInput, { now: timestamp }).outcome.accepted).toBe(false);
  expect(
    initFork(forkInput, {
      now: timestamp,
      orchestrationFork: { ...witnessed, draftBundleDigest: 'tampered' },
    }).outcome.accepted,
  ).toBe(false);
  expect(
    initFork(forkInput, {
      now: timestamp,
      orchestrationFork: {
        ...witnessed,
        nextTarget: { kind: 'graph_outcome', outcome: 'proposal' },
      },
    }).outcome.accepted,
  ).toBe(false);
  await start(false);
  const put = async (text: string) =>
    (
      await result<{ digest: string }>('blob.put', {
        contentBase64: Buffer.from(text).toString('base64'),
      })
    ).digest;
  const [verifierDigest, testSetDigest, referenceOutputDigest] = await Promise.all([
    put('# Control manifest only; never executed.\n'),
    put('[]'),
    put('[]'),
  ]);
  const manifest = await put(
    canonicalJson({
      verifierDigest,
      testSetDigest,
      referenceOutputDigest,
      toolchain: { version: 'flat-experiment-control', verifierExecutable: hostPython() },
      compilerArgs: [],
      metric: 'score',
      direction: 'maximize',
      aggregation: 'single',
    }),
  );
  const experiment = {
    experimentId: 'flat-paired-negative',
    sourceRunId: 'historical-source',
    sourceCheckpointId: checkpoint.checkpointId,
    sourceEventSeq: checkpoint.sourceEventSeq,
    sourceBundleDigest: checkpoint.sourceBundleDigest,
    targetLoopPath: [],
    targetLoopNodeId: 'search',
    evalSpecManifestDigest: manifest,
    permissionPolicyDigest: computeCanonicalDigest({}),
    reportSelectionPolicy: 'final_incumbent_fresh_only',
    evalGateSpec: {
      gateId: 'score',
      evalSpecDigest: manifest,
      objectiveMetric: 'score',
      direction: 'maximize',
      minImprovement: 1,
    },
  };
  const experimentSpecDigest = await put(canonicalJson(experiment));
  const fork = async (newRunId: string, draftBundle: WorkflowBundle) =>
    request('fork', {
      sourceRunId: 'historical-source',
      newRunId,
      checkpointId: checkpoint.checkpointId,
      draftBundle,
      experimentSpecDigest,
      idempotencyKey: newRunId,
      proposalId: newRunId,
    });
  const incompatible = await fork('changed-prefix', drift);
  expect(incompatible).toMatchObject({
    error: {
      data: { diagnostics: [expect.objectContaining({ code: 'fork_prefix_incompatible' })] },
    },
  });
  expect(await request('inspect', { runId: 'changed-prefix' })).toHaveProperty('error');

  for (const [runId, draft] of [
    ['baseline-copy', original],
    ['proposal-copy', proposal],
  ] as const) {
    const command = await fork(runId, draft);
    expect(command).toHaveProperty('result');
    expect(await fork(runId, draft)).toMatchObject({
      result: 'result' in command ? command.result : undefined,
    });
    expect((await readEvents(runId)).events[0]).toMatchObject({
      kind: 'RunInitializedLangGraphForkV1',
      baseline: {
        orchestration: 'langgraph-v1',
        entryArtifacts: { frozen: { digest } },
        forkOrigin: {
          sourceRunId: 'historical-source',
          sourceCheckpointId: checkpoint.checkpointId,
        },
      },
    });
  }
  await start(false);
  for (const [runId, expected] of [
    ['baseline-copy', 'baseline'],
    ['proposal-copy', 'proposal'],
  ] as const) {
    const started = await fork(runId, runId === 'baseline-copy' ? original : proposal);
    if (!('result' in started)) throw new Error('Missing stable fork receipt');
    const targetActivationId = (started.result as MutationResult).waitingReasons[0]!.activationId;
    expect(
      await result('submit', {
        runId,
        targetActivationId,
        actorId: 'pair',
        idempotencyKey: 'execution',
      }),
    ).toMatchObject({ status: 'completed' });
    const events = (await readEvents(runId)).events;
    expect(events.filter(event => event.kind === 'AttemptCreated')).toEqual([
      expect.objectContaining({
        attempt: expect.objectContaining({
          nodeId: 'candidate',
          bindings: [expect.objectContaining({ ref: expect.objectContaining({ digest }) })],
        }),
      }),
    ]);
    expect(events.find(event => event.kind === 'RunTerminated')).toMatchObject({
      completedOutcome: expected,
    });
  }
  const compare = {
    baselineRunId: 'baseline-copy',
    proposedRunId: 'proposal-copy',
    experimentSpecDigest,
  };
  const unqualified = await result<{ comparable: boolean; reasons: string[]; verdict?: unknown }>(
    'compare',
    compare,
  );
  expect(unqualified.comparable).toBe(false);
  expect(unqualified.reasons).toContain('report_selection_mismatch');
  expect(unqualified.verdict).toBeUndefined();
  const drifted = await result<{ comparable: boolean; reasons: string[] }>('compare', {
    ...compare,
    evalGateSpec: { ...experiment.evalGateSpec, minImprovement: 2 },
  });
  expect(drifted.reasons).toContain('experiment_binding_mismatch');
  expect(await readEvents('historical-source')).toEqual(sourceBefore);
});
