import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import {
  type ArtifactRef,
  type CompiledEnvelope,
  computeBundleDigest,
  computeGraphDigest,
} from '@adf/kernel';
import { computeEnvelopeDigest, type PluginCompileInput } from '@adf/plugin-sdk';
import {
  type EventsResult,
  encodeFrame,
  type InspectRunResult,
  type MutationResult,
  type OversizedCasSpill,
  type RpcResponse,
  RpcServer,
  StdioRpcTransport,
} from '@adf/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DriverService, PluginRegistry, routerPlugin } from '../src/index.js';
import { bundleFor, router } from './fixtures/workflow.js';

const parameters = { route: { score: 12 } };
let directory: string;
let driver: DriverService;
let server: RpcServer;
let sequence = 0;
let policy: Readonly<Record<string, unknown>>;
async function request(method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> {
  return (await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params }))!;
}
async function result<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await request(method, params);
  if ('error' in response) {
    throw new Error(JSON.stringify(response.error));
  }
  return response.result as T;
}
async function handshake(maxFrameBytes = 4 * 1024 * 1024): Promise<void> {
  await result('initialize', {
    maxFrameBytes,
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'test', version: '1', language: 'typescript' },
  });
}
async function run(runId: string, bundle = bundleFor(), runMode = 'production') {
  return result<{
    status: string;
    waitingReasons: { activationId: string; nodeId: string }[];
    headEventSeq: number;
  }>('run', {
    runId,
    bundle,
    runMode,
    parameters,
    entryArtifacts: {},
    idempotencyKey: `create:${runId}`,
  });
}
async function activationPreview(runId: string, targetActivationId: string) {
  return result<{ envelope: CompiledEnvelope; envelopeDigest: string; status: string }>('preview', {
    mode: 'activation',
    runId,
    targetActivationId,
  });
}
async function inspect(runId: string) {
  return result<{
    checkpoints: Record<string, { checkpointId: string; resumable: boolean }>;
    trajectory: { attempts: { attemptId: string; envelopeDigest: string; status: string }[] };
    waitingReasons: { activationId: string; code: string }[];
    headEventSeq: number;
  }>('inspect', { runId });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-test-'));
  policy = { writable: false };
  driver = new DriverService({
    dataDir: join(directory, 'data'),
    policy: () => ({ permissionPolicy: policy }),
  });
  server = new RpcServer(driver);
  await handshake();
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe('2A compilation and mutation boundary', () => {
  it('previews the ordinary first explicit node and confirms the exact persisted envelope', async () => {
    const started = await run('ordinary');
    const targetActivationId = started.waitingReasons[0]!.activationId;
    const preview = await activationPreview('ordinary', targetActivationId);
    expect(preview.status).toBe('compiled');
    expect((await inspect('ordinary')).headEventSeq).toBe(started.headEventSeq);
    const params = {
      runId: 'ordinary',
      targetActivationId,
      actorId: 'user',
      idempotencyKey: 'submit',
      expectedEnvelopeDigest: preview.envelopeDigest,
    };
    const submitted = await result('submit', params);
    expect(submitted).toMatchObject({ status: 'completed' });
    const after = await inspect('ordinary');
    expect(after.trajectory.attempts[0]!.envelopeDigest).toBe(preview.envelopeDigest);
    const recorded = await result('preview', {
      mode: 'recorded',
      runId: 'ordinary',
      attemptId: after.trajectory.attempts[0]!.attemptId,
    });
    expect(recorded).toMatchObject({ envelope: preview.envelope });
    expect(await result('submit', params)).toStrictEqual(submitted);
    expect(await request('submit', { ...params, actorId: 'different' })).toMatchObject({
      error: { code: -32010 },
    });
  });

  it.each([true, false])(
    'publishes running state before router execution (confirmed=%s)',
    async confirmed => {
      let entered!: () => void;
      let release!: () => void;
      const executing = new Promise<void>(resolve => {
        entered = resolve;
      });
      const paused = new Promise<void>(resolve => {
        release = resolve;
      });
      driver = new DriverService({
        dataDir: join(directory, 'observed'),
        registry: new PluginRegistry([
          {
            ...routerPlugin,
            async execute(envelope, capabilities) {
              entered();
              await paused;
              return routerPlugin.execute(envelope, capabilities);
            },
          },
        ]),
      });
      server = new RpcServer(driver);
      await handshake();
      const started = await run('observed');
      const targetActivationId = started.waitingReasons[0]!.activationId;
      const preview = await activationPreview('observed', targetActivationId);
      const submitting = result('submit', {
        runId: 'observed',
        targetActivationId,
        actorId: 'user',
        idempotencyKey: 'submit',
        ...(confirmed ? { expectedEnvelopeDigest: preview.envelopeDigest } : {}),
      });
      await executing;
      try {
        const exposed = await inspect('observed');
        expect(exposed.headEventSeq).toBeGreaterThan(started.headEventSeq);
        expect(exposed.trajectory.attempts).toHaveLength(1);
        expect(exposed.trajectory.attempts[0]!.status).toBe('running');
        expect(exposed.waitingReasons[0]!.code).toBe('attempt_running');
      } finally {
        release();
      }
      expect(await submitting).toMatchObject({ status: 'completed' });
      expect((await inspect('observed')).trajectory.attempts[0]!.status).toBe('succeeded');
    },
  );

  it('whitelists policy fields without leaking overrides or freezing provider objects', async () => {
    let observed: PluginCompileInput | undefined;
    const permissionPolicy = { nested: { allowed: true } };
    const injected = {
      permissionPolicy,
      logicalWorkspaceSpec: { logical: 'workspace' },
      frozenToolchainFacts: { tool: '1' },
      runId: 'bad',
      attemptId: 'bad',
      workspaceDir: '/bad',
      now: 'bad',
      parameters: { route: { score: 0 } },
      bindings: [{ consumerPort: 'bad' }],
      resolvedAssets: { bad: true },
      config: { bad: true },
      nodeId: 'bad',
    };
    driver = new DriverService({
      dataDir: join(directory, 'policy'),
      policy: () => injected,
      registry: new PluginRegistry([
        {
          ...routerPlugin,
          compile(input) {
            observed = input;
            return routerPlugin.compile(input);
          },
        },
      ]),
    });
    server = new RpcServer(driver);
    await handshake();
    const node = { ...router(), inputs: { original: { kind: 'json' as const, required: true } } };
    const base = bundleFor({ route: node });
    const graph = { ...base.graphs[base.entry]!, inputs: { original: { kind: 'json' as const } } };
    const graphDigest = computeGraphDigest(graph);
    const content = {
      irVersion: base.irVersion,
      entry: graphDigest,
      graphs: { [graphDigest]: graph },
    };
    const bundle = { ...content, bundleDigest: computeBundleDigest(content) };
    const stored = await driver.blobs.putBytes(Buffer.from('{}'));
    const artifact: ArtifactRef = {
      id: 'original',
      version: 1,
      digest: stored.digest,
      kind: 'json',
      producerAttemptId: null,
      parents: [],
    };
    const started = await result<MutationResult>('run', {
      runId: 'policy',
      bundle,
      runMode: 'production',
      parameters,
      entryArtifacts: { original: artifact },
      idempotencyKey: 'run',
    });
    await activationPreview('policy', started.waitingReasons[0]!.activationId);
    expect(observed).toBeDefined();
    for (const key of ['runId', 'attemptId', 'workspaceDir', 'now']) {
      expect(observed).not.toHaveProperty(key);
    }
    expect(observed).toMatchObject({
      parameters,
      config: router().config,
      nodeId: 'route',
      permissionPolicy,
      logicalWorkspaceSpec: injected.logicalWorkspaceSpec,
      frozenToolchainFacts: injected.frozenToolchainFacts,
    });
    expect(observed!.bindings).toStrictEqual([{ consumerPort: 'original', ref: artifact }]);
    expect(observed!.resolvedAssets).toStrictEqual({});
    expect(observed!.permissionPolicy).not.toBe(permissionPolicy);
    expect(Object.isFrozen(observed!.permissionPolicy)).toBe(true);
    expect(Object.isFrozen(permissionPolicy)).toBe(false);
  });

  it.each(['promptRef', 'skills', 'memories'] as const)(
    'rejects missing or corrupted compiled %s refs without recording an envelope',
    async field => {
      let refDigest = 'a'.repeat(64);
      driver = new DriverService({
        dataDir: join(directory, 'assets'),
        registry: new PluginRegistry([
          {
            ...routerPlugin,
            compile(input) {
              const ref = { id: 'missing', version: 1, digest: refDigest };
              const envelope = {
                ...routerPlugin.compile(input),
                [field]:
                  field === 'promptRef'
                    ? ref
                    : field === 'skills'
                      ? [{ ...ref, mode: 'required' }]
                      : [ref],
              };
              return { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) };
            },
          },
        ]),
      });
      server = new RpcServer(driver);
      await handshake();
      refDigest = (await driver.blobs.putBytes(Buffer.from('valid asset'))).digest;
      await run('valid', bundleFor({ route: router(undefined, 'auto') }));
      const validAttempt = (await inspect('valid')).trajectory.attempts[0]!;
      expect(validAttempt.status).toBe('succeeded');
      expect(
        await result('preview', {
          mode: 'recorded',
          runId: 'valid',
          attemptId: validAttempt.attemptId,
        }),
      ).toMatchObject({ status: 'compiled' });
      refDigest = 'a'.repeat(64);
      for (const runId of ['missing', 'corrupted']) {
        if (runId === 'corrupted') {
          refDigest = (await driver.blobs.putBytes(Buffer.from('asset'))).digest;
          writeFileSync(
            join(driver.blobs.dataDir, 'blobs', 'sha256', refDigest.slice(0, 2), refDigest),
            'corrupted',
          );
        }
        await run(runId, bundleFor({ route: router(undefined, 'auto') }));
        const attempt = (await inspect(runId)).trajectory.attempts[0]!;
        expect(attempt.status).toBe('compile_failed');
        expect(
          await result('preview', { mode: 'recorded', runId, attemptId: attempt.attemptId }),
        ).toStrictEqual({
          status: 'no_recorded_envelope',
          attemptStatus: 'compile_failed',
        });
        expect(JSON.stringify(await result('events', { runId, afterEventSeq: 0 }))).not.toContain(
          '"compiledContext"',
        );
      }
    },
  );

  it('isolates every inspect DTO from subsequent inspect and activation preview', async () => {
    const bundle = bundleFor({
      first: router(undefined, 'auto'),
      gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] },
      last: router(),
    });
    await run('isolated', bundle);
    const original = await result<InspectRunResult>('inspect', { runId: 'isolated' });
    expect(original.openGates).toHaveLength(1);
    const exposed = await result<InspectRunResult>('inspect', { runId: 'isolated' });
    for (const object of [
      exposed.frames,
      exposed.openGates[0]!,
      exposed.factsSummary.activations as object,
      exposed.checkpoints,
      exposed.trajectory,
    ]) {
      for (const key of Object.keys(object)) {
        Reflect.deleteProperty(object, key);
      }
    }
    expect(await result('inspect', { runId: 'isolated' })).toStrictEqual(original);
    const gate = original.openGates[0]!;
    await result('decide_gate', {
      runId: 'isolated',
      actorId: 'user',
      idempotencyKey: 'decide',
      decisionId: 'decision',
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      outcome: 'pass',
    });
    const waiting = await inspect('isolated');
    const targetActivationId = waiting.waitingReasons[0]!.activationId;
    const before = await activationPreview('isolated', targetActivationId);
    const dto = await result<InspectRunResult>('inspect', { runId: 'isolated' });
    Reflect.deleteProperty(dto.frames, Object.keys(dto.frames)[0]!);
    Reflect.deleteProperty(dto.factsSummary.activations as object, targetActivationId);
    expect(await activationPreview('isolated', targetActivationId)).toStrictEqual(before);
    expect(await inspect('isolated')).toStrictEqual(waiting);
  });

  it('spills an oversized successful mutation over stdio and preserves the committed result', async () => {
    const maxFrameBytes = 3800;
    const runRequest = {
      jsonrpc: '2.0',
      id: 2,
      method: 'run',
      params: {
        runId: 'r',
        bundle: bundleFor(),
        runMode: 'production',
        parameters,
        entryArtifacts: {},
        idempotencyKey: 'run',
      },
    };
    runRequest.params.runId = 'r'.repeat(3111 - encodeFrame(runRequest).length + 1);
    expect(encodeFrame(runRequest).length).toBe(3111);
    const responses: RpcResponse[] = [];
    const input = new PassThrough();
    let responseReady: () => void;
    const output = new Writable({
      write(chunk, _encoding, callback) {
        expect(chunk.length).toBeLessThanOrEqual(maxFrameBytes);
        responses.push(JSON.parse(chunk.toString()));
        responseReady();
        callback();
      },
    });
    const serving = new StdioRpcTransport(new RpcServer(driver), input, output).serve();
    async function send(message: unknown) {
      const received = new Promise<void>(resolve => {
        responseReady = resolve;
      });
      input.write(encodeFrame(message));
      await received;
    }
    try {
      await send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          maxFrameBytes,
          protocolVersion: 'adf.rpc/v1',
          irVersions: ['wf.ir/v1'],
          clientInfo: { name: 'stdio', version: '1', language: 'typescript' },
        },
      });
      await send(runRequest);
      expect(responses[1]).toMatchObject({ jsonrpc: '2.0', id: 2, result: { oversized: true } });
      const placeholder = (responses[1] as { result: OversizedCasSpill }).result;
      await send({
        jsonrpc: '2.0',
        id: 3,
        method: 'blob.get',
        params: { digest: placeholder.blobDigest },
      });
      const exported = (responses[2] as { result: { stagedPath: string } }).result;
      const bytes = readFileSync(exported.stagedPath);
      expect(bytes.length).toBe(placeholder.byteLength);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(placeholder.blobDigest);
      const committed = JSON.parse(bytes.toString()) as MutationResult;
      expect(committed).toMatchObject({
        accepted: true,
        runId: runRequest.params.runId,
        status: 'running',
      });
      await send({
        jsonrpc: '2.0',
        id: 4,
        method: 'inspect',
        params: { runId: runRequest.params.runId },
      });
      const inspectedSpill = (responses[3] as { result: OversizedCasSpill }).result;
      await send({
        jsonrpc: '2.0',
        id: 5,
        method: 'blob.get',
        params: { digest: inspectedSpill.blobDigest },
      });
      const inspected = JSON.parse(
        readFileSync(
          (responses[4] as { result: { stagedPath: string } }).result.stagedPath,
          'utf8',
        ),
      );
      expect(inspected.run).toMatchObject({
        runId: committed.runId,
        status: committed.status,
        headEventSeq: committed.headEventSeq,
      });
      expect(inspected.waitingReasons).toStrictEqual(committed.waitingReasons);
    } finally {
      input.end();
      await serving;
    }
    expect(responses).toHaveLength(5);
  });

  it('rejects a 1908-character ID before committing a legal submit frame', async () => {
    const started = await run(
      'r',
      bundleFor({
        gate: {
          kind: 'gate',
          inputs: {},
          outcomes: ['pass', 'reject'],
          activationMode: 'explicit',
        },
      }),
    );
    const before = await result<InspectRunResult>('inspect', { runId: 'r' });
    const params = {
      runId: 'r',
      targetActivationId: started.waitingReasons[0]!.activationId,
      actorId: 'a',
      idempotencyKey: 's',
    };
    server = new RpcServer(driver);
    await handshake(2048);
    const message = { jsonrpc: '2.0', id: 'x'.repeat(1908), method: 'submit', params };
    expect(encodeFrame(message).length).toBeLessThanOrEqual(2048);
    const response = await server.dispatch(message);
    expect(response).toMatchObject({
      id: message.id,
      error: { code: -32600, data: { code: 'frame_too_large' } },
    });
    expect(encodeFrame(response).length).toBeLessThanOrEqual(2048);
    expect(await result('inspect', { runId: 'r' })).toStrictEqual(before);
    expect(before.openGates).toStrictEqual([]);
    // The same key is still unused; a short-ID request can open the gate.
    await result('submit', params);
    const after = await result<InspectRunResult>('inspect', { runId: 'r' });
    expect(after.openGates).toHaveLength(1);
    expect(after.headEventSeq).toBeGreaterThan(before.headEventSeq);
  });

  it('spills an entire events page when its event placeholder fits only via generic CAS', async () => {
    const started = await run('r', {
      ...bundleFor(),
      sourceMap: { description: 'x'.repeat(3000) },
    });
    server = new RpcServer(driver);
    await handshake(2048);
    const message = {
      jsonrpc: '2.0',
      id: 'x',
      method: 'events',
      params: { runId: 'r', afterEventSeq: 0 },
    };
    message.id = 'x'.repeat(1926 - encodeFrame(message).length + 1);
    expect(encodeFrame(message).length).toBe(1926);
    const response = await server.dispatch(message);
    expect(response).toMatchObject({ jsonrpc: '2.0', id: message.id, result: { oversized: true } });
    expect(encodeFrame(response).length).toBeLessThanOrEqual(2048);
    const placeholder = (response as { result: OversizedCasSpill }).result;
    const exported = await result<{ stagedPath: string }>('blob.get', {
      digest: placeholder.blobDigest,
    });
    const pageBytes = readFileSync(exported.stagedPath);
    expect(createHash('sha256').update(pageBytes).digest('hex')).toBe(placeholder.blobDigest);
    expect(pageBytes.length).toBe(placeholder.byteLength);
    const page = JSON.parse(pageBytes.toString()) as EventsResult;
    expect(page).toMatchObject({
      events: [{ oversized: true, eventSeq: 1, kind: 'RunInitialized' }],
      nextCursor: 1,
      headEventSeq: started.headEventSeq,
      hasMore: true,
    });
    expect(await request('events', { runId: 'r', afterEventSeq: 0, maxBytes: 100 })).toMatchObject({
      error: { code: -32602 },
    });
  });

  it('isolates events, all preview modes and initial and replayed mutation receipts', async () => {
    const bundle = bundleFor({ first: router(undefined, 'auto'), second: router() });
    const started = await run('isolated-all', bundle);
    const savedReceipt = structuredClone(started);
    const before = await inspect('isolated-all');
    const targetActivationId = started.waitingReasons[0]!.activationId;
    const checkpointId = Object.values(before.checkpoints).find(
      checkpoint => checkpoint.resumable,
    )!.checkpointId;
    const activation = await activationPreview('isolated-all', targetActivationId);
    const draftParams = {
      mode: 'draft',
      sourceRunId: 'isolated-all',
      checkpointId,
      draftBundle: bundle,
    };
    const draft = await result<{ envelope: CompiledEnvelope }>('preview', draftParams);
    const savedDraft = structuredClone(draft);
    Reflect.set(draft.envelope.payload, 'parameter', -100);
    expect(await result('preview', draftParams)).toStrictEqual(savedDraft);
    const savedActivation = structuredClone(activation);
    Reflect.set(activation.envelope.payload, 'parameter', -100);
    expect(await activationPreview('isolated-all', targetActivationId)).toStrictEqual(
      savedActivation,
    );
    const eventsParams = { runId: 'isolated-all', afterEventSeq: 0 };
    const events = await result<EventsResult>('events', eventsParams);
    const savedEvents = structuredClone(events);
    const first = events.events[0]!;
    if (!('kind' in first) || first.kind !== 'RunInitialized' || !('baseline' in first)) {
      throw new Error('expected RunInitialized');
    }
    Reflect.set(first.baseline.parameters, 'route', { score: -100 });
    Reflect.set(first.baseline, 'runMode', 'debug');
    expect(await result('events', eventsParams)).toStrictEqual(savedEvents);
    const recordedParams = {
      mode: 'recorded',
      runId: 'isolated-all',
      attemptId: before.trajectory.attempts[0]!.attemptId,
    };
    const recorded = await result<{ envelope: CompiledEnvelope }>('preview', recordedParams);
    const savedRecorded = structuredClone(recorded);
    Reflect.set(recorded.envelope.payload, 'parameter', -100);
    Reflect.set(recorded.envelope, 'envelopeDigest', 'bad');
    expect(await result('preview', recordedParams)).toStrictEqual(savedRecorded);
    Reflect.set(started, 'headEventSeq', -1);
    Reflect.set(started.waitingReasons[0]!, 'activationId', 'bad');
    const replay = await run('isolated-all', bundle);
    expect(replay).toStrictEqual(savedReceipt);
    Reflect.set(replay.waitingReasons, 'length', 0);
    expect(await run('isolated-all', bundle)).toStrictEqual(savedReceipt);
    expect(await inspect('isolated-all')).toStrictEqual(before);
    expect(await activationPreview('isolated-all', targetActivationId)).toStrictEqual(
      savedActivation,
    );
    expect(await result('preview', draftParams)).toStrictEqual(savedDraft);
  });

  it('does not read or base64-encode 900 KiB when a 512-byte frame cannot inline it', async () => {
    const bytes = Buffer.alloc(900 * 1024, 0x5a);
    const { digest } = await driver.blobs.putBytes(bytes);
    server = new RpcServer(driver);
    await handshake(512);
    const read = vi.spyOn(driver.blobs, 'read');
    const allocation = vi.spyOn(Buffer, 'allocUnsafe');
    const encode = vi.spyOn(Buffer.prototype, 'toString');
    let response: RpcResponse;
    try {
      response = await request('blob.get', { digest, inlineBase64: true });
      expect(read).not.toHaveBeenCalled();
      expect(allocation.mock.calls.some(([size]) => size >= bytes.length)).toBe(false);
      expect(encode.mock.calls.some(([encoding]) => encoding === 'base64')).toBe(false);
    } finally {
      read.mockRestore();
      allocation.mockRestore();
      encode.mockRestore();
    }
    expect(response).toMatchObject({
      result: { digest, byteLength: bytes.length, stagedPath: expect.any(String) },
    });
    expect(
      readFileSync((response as { result: { stagedPath: string } }).result.stagedPath),
    ).toStrictEqual(bytes);
    expect(encodeFrame(response).length).toBeLessThanOrEqual(512);
  });

  it('rejects a changed policy atomically and preserves awaiting_submit', async () => {
    const started = await run('drift');
    const targetActivationId = started.waitingReasons[0]!.activationId;
    const preview = await activationPreview('drift', targetActivationId);
    policy = { writable: true };
    expect(
      await request('submit', {
        runId: 'drift',
        targetActivationId,
        actorId: 'user',
        idempotencyKey: 'submit',
        expectedEnvelopeDigest: preview.envelopeDigest,
      }),
    ).toMatchObject({
      error: {
        code: -32012,
        data: { code: 'stale_conflict', kernelCode: 'envelope_digest_mismatch' },
      },
    });
    const after = await inspect('drift');
    expect(after.headEventSeq).toBe(started.headEventSeq);
    expect(after.trajectory.attempts).toStrictEqual([]);
    expect(after.waitingReasons[0]!.code).toBe('awaiting_submit');
  });

  it('draft previews match actual starts across distinct fork IDs', async () => {
    const bundle = bundleFor({
      first: router(undefined, 'auto'),
      second: router(),
      downstream: { ...router(), inputs: { pending: { kind: 'json', required: false } } },
    });
    await run('source', bundle);
    const source = await inspect('source');
    const checkpointId = Object.values(source.checkpoints).find(
      checkpoint => checkpoint.resumable,
    )!.checkpointId;
    const draftParams = { mode: 'draft', sourceRunId: 'source', checkpointId, draftBundle: bundle };
    const draft = await result<{ envelopeDigest: string }>('preview', draftParams);
    expect(await result('preview', { ...draftParams, targetNodeId: 'downstream' })).toStrictEqual({
      status: 'pending_bindings',
      pendingBindings: ['pending'],
    });
    for (const newRunId of ['fork-one', 'fork-two']) {
      const fork = await result<{ waitingReasons: { activationId: string }[] }>('fork', {
        sourceRunId: 'source',
        newRunId,
        checkpointId,
        draftBundle: bundle,
        idempotencyKey: `fork:${newRunId}`,
      });
      const targetActivationId = fork.waitingReasons[0]!.activationId;
      const preview = await activationPreview(newRunId, targetActivationId);
      expect(preview.envelopeDigest).toBe(draft.envelopeDigest);
      await result('submit', {
        runId: newRunId,
        targetActivationId,
        actorId: 'user',
        idempotencyKey: 'submit',
        expectedEnvelopeDigest: draft.envelopeDigest,
      });
      expect(
        (await inspect(newRunId)).trajectory.attempts.some(
          attempt => attempt.envelopeDigest === draft.envelopeDigest,
        ),
      ).toBe(true);
    }
  });

  it('draft pending bindings distinguish stable entries, upstream overwrites and absent ports', async () => {
    driver = new DriverService({
      dataDir: join(directory, 'draft'),
      registry: new PluginRegistry([{ ...routerPlugin, validateConfig: () => [] }]),
    });
    server = new RpcServer(driver);
    await handshake();
    const base = bundleFor({
      first: router(undefined, 'auto'),
      skipped: { ...router(), outputs: { stable: { kind: 'json' } } },
      producer: {
        ...router(),
        outputs: { overwritten: { kind: 'json' }, produced: { kind: 'json' } },
      },
      downstream: {
        ...router(),
        inputs: {
          staticAlias: { kind: 'json', required: true, fromPort: 'stable' },
          overwritten: { kind: 'json', required: true },
          newAlias: { kind: 'json', required: true, fromPort: 'produced' },
          absent: { kind: 'json', required: false },
        },
      },
    });
    const graph = {
      ...base.graphs[base.entry]!,
      inputs: { stable: { kind: 'json' as const }, overwritten: { kind: 'json' as const } },
      edges: base.graphs[base.entry]!.edges.map(edge =>
        edge.from === 'first' && edge.outcome === 'pass'
          ? { ...edge, to: { kind: 'node' as const, nodeId: 'producer' } }
          : edge,
      ),
    };
    const graphDigest = computeGraphDigest(graph);
    const content = {
      irVersion: base.irVersion,
      entry: graphDigest,
      graphs: { [graphDigest]: graph },
    };
    const bundle = { ...content, bundleDigest: computeBundleDigest(content) };
    const stored = await driver.blobs.putBytes(Buffer.from('{}'));
    const artifact: ArtifactRef = {
      id: 'entry',
      version: 1,
      digest: stored.digest,
      kind: 'json',
      producerAttemptId: null,
      parents: [],
    };
    await result('run', {
      runId: 'source',
      bundle,
      runMode: 'production',
      parameters,
      entryArtifacts: { stable: artifact, overwritten: { ...artifact, id: 'overwritten' } },
      idempotencyKey: 'run',
    });
    const checkpointId = Object.values((await inspect('source')).checkpoints).find(
      checkpoint => checkpoint.resumable,
    )!.checkpointId;
    expect(
      await result('preview', {
        mode: 'draft',
        sourceRunId: 'source',
        checkpointId,
        draftBundle: bundle,
        targetNodeId: 'downstream',
      }),
    ).toStrictEqual({
      status: 'pending_bindings',
      pendingBindings: ['overwritten', 'newAlias', 'absent'],
    });
  });

  it('draft pending bindings account for the outcome of each edge leading to the target', async () => {
    const base = bundleFor({
      first: router(undefined, 'auto'),
      gate: {
        kind: 'gate',
        inputs: {},
        outcomes: ['pass', 'reject'],
        activationMode: 'explicit',
        rejectFeedbackOutput: { port: 'stable', spec: { kind: 'json' } },
      },
      downstream: {
        ...router(),
        inputs: { frozen: { kind: 'json', required: true, fromPort: 'stable' } },
      },
    });
    const graph = {
      ...base.graphs[base.entry]!,
      inputs: { stable: { kind: 'json' as const } },
      edges: base.graphs[base.entry]!.edges.map(edge =>
        edge.from === 'gate' && edge.outcome === 'reject'
          ? { ...edge, to: { kind: 'graph_outcome' as const, outcome: 'done' } }
          : edge,
      ),
    };
    const graphDigest = computeGraphDigest(graph);
    const content = {
      irVersion: base.irVersion,
      entry: graphDigest,
      graphs: { [graphDigest]: graph },
    };
    const bundle = { ...content, bundleDigest: computeBundleDigest(content) };
    const stored = await driver.blobs.putBytes(Buffer.from('{}'));
    const artifact: ArtifactRef = {
      id: 'stable',
      version: 1,
      digest: stored.digest,
      kind: 'json',
      producerAttemptId: null,
      parents: [],
    };
    await result('run', {
      runId: 'source',
      bundle,
      runMode: 'production',
      parameters,
      entryArtifacts: { stable: artifact },
      idempotencyKey: 'run',
    });
    const checkpointId = Object.values((await inspect('source')).checkpoints).find(
      checkpoint => checkpoint.resumable,
    )!.checkpointId;
    expect(
      await result('preview', {
        mode: 'draft',
        sourceRunId: 'source',
        checkpointId,
        draftBundle: bundle,
        targetNodeId: 'downstream',
      }),
    ).toStrictEqual({ status: 'pending_bindings', pendingBindings: [] });
  });

  it('reports an uncompiled attempt without a fabricated envelope', async () => {
    driver = new DriverService({
      dataDir: join(directory, 'failed'),
      registry: new PluginRegistry([
        {
          ...routerPlugin,
          compile() {
            throw new Error('compile failure');
          },
        },
      ]),
    });
    server = new RpcServer(driver);
    await handshake();
    await run('failure', bundleFor({ route: router(undefined, 'auto') }));
    const attempt = (await inspect('failure')).trajectory.attempts[0]!;
    expect(
      await result('preview', { mode: 'recorded', runId: 'failure', attemptId: attempt.attemptId }),
    ).toStrictEqual({ status: 'no_recorded_envelope', attemptStatus: 'compile_failed' });
  });

  it.each(['production', 'debug'])(
    'rejects production forks from %s sources before kernel fork',
    async sourceMode => {
      const bundle = bundleFor();
      await run('source', bundle, sourceMode);
      const params = {
        idempotencyKey: 'fork',
        newRunId: 'new',
        sourceRunId: 'source',
        checkpointId: 'unused',
        draftBundle: bundle,
      };
      expect(await request('fork', { ...params, runMode: 'production' })).toMatchObject({
        error: { code: -32021, data: { code: 'production_fork_not_supported' } },
      });
      expect(await request('fork', { ...params, runMode: null })).toMatchObject({
        error: { data: { code: 'invalid_fork_run_mode' } },
      });
      expect(await request('fork', { ...params, runMode: 'other' })).toMatchObject({
        error: { data: { code: 'invalid_fork_run_mode' } },
      });
    },
  );

  it('pages an oversized RunInitialized via CAS without stalling the cursor', async () => {
    const bundle = { ...bundleFor(), sourceMap: { description: '中'.repeat(2000) } };
    const started = await run('large', bundle);
    server = new RpcServer(driver);
    await handshake(1024);
    const page = await result<{
      events: {
        oversized: boolean;
        eventSeq: number;
        kind: string;
        blobDigest: string;
        byteLength: number;
      }[];
      nextCursor: number;
      hasMore: boolean;
    }>('events', { runId: 'large', afterEventSeq: 0 });
    const spill = page.events[0]!;
    expect(spill).toMatchObject({ oversized: true, eventSeq: 1, kind: 'RunInitialized' });
    const exported = await result<{ stagedPath: string }>('blob.get', { digest: spill.blobDigest });
    const bytes = readFileSync(exported.stagedPath);
    expect(bytes.length).toBe(spill.byteLength);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(spill.blobDigest);
    expect(JSON.parse(bytes.toString())).toMatchObject({ eventSeq: 1, bundle });
    let cursor = page.nextCursor;
    while (cursor < started.headEventSeq) {
      const next = await result<{ nextCursor: number }>('events', {
        runId: 'large',
        afterEventSeq: cursor,
      });
      expect(next.nextCursor).toBeGreaterThan(cursor);
      cursor = next.nextCursor;
    }
    expect(cursor).toBe(started.headEventSeq);
  });

  it('rejects staging symlink escapes and never overwrites an exported file', async () => {
    const outside = join(directory, 'outside');
    writeFileSync(outside, 'secret');
    const symlink = join(driver.blobs.stagingDir, 'escape');
    symlinkSync(outside, symlink);
    expect(await request('blob.put', { sourcePath: symlink })).toMatchObject({
      error: { code: -32032 },
    });
    const bytes = Buffer.from('artifact');
    const sourcePath = join(driver.blobs.stagingDir, 'source');
    writeFileSync(sourcePath, bytes);
    const stored = await result<{ digest: string }>('blob.put', { sourcePath });
    const first = await result<{ stagedPath: string }>('blob.get', { digest: stored.digest });
    writeFileSync(first.stagedPath, 'changed');
    const second = await result<{ stagedPath: string }>('blob.get', { digest: stored.digest });
    expect(second.stagedPath).not.toBe(first.stagedPath);
    expect(readFileSync(first.stagedPath, 'utf8')).toBe('changed');
    expect(readFileSync(second.stagedPath)).toStrictEqual(bytes);
  });

  it('rejects a changed CAS asset between preview and confirmation', async () => {
    const stored = await result<{ digest: string }>('blob.put', {
      contentBase64: Buffer.from('policy v1').toString('base64'),
    });
    const node = router({
      ...router().config,
      policyRef: { id: 'policy', version: 1, kind: 'policy', digest: stored.digest },
    });
    const started = await run('asset', bundleFor({ route: node }));
    const targetActivationId = started.waitingReasons[0]!.activationId;
    const preview = await activationPreview('asset', targetActivationId);
    const digest = stored.digest;
    const casPath = join(driver.blobs.dataDir, 'blobs', 'sha256', digest.slice(0, 2), digest);
    writeFileSync(casPath, 'changed');
    expect(
      await request('submit', {
        runId: 'asset',
        targetActivationId,
        actorId: 'user',
        idempotencyKey: 'submit',
        expectedEnvelopeDigest: preview.envelopeDigest,
      }),
    ).toMatchObject({ error: { code: -32012 } });
    const after = await inspect('asset');
    expect(after.headEventSeq).toBe(started.headEventSeq);
    expect(after.waitingReasons[0]!.code).toBe('awaiting_submit');
  });

  it('rejects expected digest on gates and supports kernel decision idempotency', async () => {
    const bundle = bundleFor({
      gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'], activationMode: 'explicit' },
    });
    const started = await run('gate', bundle);
    const targetActivationId = started.waitingReasons[0]!.activationId;
    const submit = { runId: 'gate', targetActivationId, actorId: 'user', idempotencyKey: 'submit' };
    expect(
      await request('submit', { ...submit, expectedEnvelopeDigest: 'a'.repeat(64) }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(
      await result('preview', { runId: 'gate', targetActivationId, mode: 'activation' }),
    ).toMatchObject({ status: 'not_exec' });
    await result('submit', submit);
    const opened = await result<{ openGates: { gateInstanceId: string; bindingDigest: string }[] }>(
      'inspect',
      { runId: 'gate' },
    );
    const gate = opened.openGates[0]!;
    const decision = {
      runId: 'gate',
      actorId: 'user',
      decisionId: 'decision',
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      outcome: 'pass',
      idempotencyKey: 'decision-one',
    };
    const decided = await result('decide_gate', decision);
    expect(decided).toMatchObject({ status: 'completed' });
    expect(
      await result('decide_gate', { ...decision, idempotencyKey: 'decision-two' }),
    ).toStrictEqual(decided);
    expect(
      await request('decide_gate', {
        ...decision,
        idempotencyKey: 'decision-three',
        decisionId: 'different',
      }),
    ).toMatchObject({ error: { code: -32012, data: { kernelCode: 'stale_gate' } } });
  });

  it('scopes run receipts globally and rejects occupied run IDs', async () => {
    const params = {
      bundle: bundleFor(),
      runMode: 'debug',
      runId: 'run-a',
      parameters,
      entryArtifacts: {},
      idempotencyKey: 'global',
    };
    const first = await result('run', params);
    expect(await result('run', params)).toStrictEqual(first);
    expect(await request('run', { ...params, runId: 'run-b' })).toMatchObject({
      error: { code: -32010 },
    });
    expect(await request('run', { ...params, idempotencyKey: 'different' })).toMatchObject({
      error: { code: -32013 },
    });
  });

  it('validates compare parameters and enforces mutation keys', async () => {
    expect(await request('compare', {})).toMatchObject({ error: { code: -32602 } });
    expect(await request('recheck_recovery', { idempotencyKey: 'check' })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await request('cancel', { runId: 'absent', actorId: 'user' })).toMatchObject({
      error: { code: -32602 },
    });
  });

  it('retries a failed router and cancels an awaiting activation', async () => {
    const failing = router(
      { ...router().config, source: { kind: 'parameter', path: ['missing'] } },
      'auto',
    );
    await run('failure', bundleFor({ route: failing }));
    const failed = await inspect('failure');
    const failedAttemptId = failed.trajectory.attempts[0]!.attemptId;
    const targetActivationId = failed.waitingReasons[0]!.activationId;
    await result('retry_step', {
      runId: 'failure',
      actorId: 'user',
      failedAttemptId,
      targetActivationId,
      idempotencyKey: 'retry',
    });
    expect((await inspect('failure')).trajectory.attempts).toHaveLength(2);
    await run('cancelled');
    expect(
      await result('cancel', { runId: 'cancelled', actorId: 'user', idempotencyKey: 'cancel' }),
    ).toMatchObject({ status: 'cancelled' });
  });
});
