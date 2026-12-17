import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  encodeFrame,
  NdjsonDecoder,
  RpcFault,
  type RpcResponse,
  RpcServer,
  StdioRpcTransport,
} from '../src/index.js';

const fixtures = JSON.parse(
  readFileSync(new URL('../fixtures/ndjson-vectors.json', import.meta.url), 'utf8'),
) as {
  vectors: {
    name: string;
    request?: unknown;
    errorCode?: number;
    result?: unknown;
    resultFields?: string[];
    repeatByte?: string;
    repeatCount?: number;
    terminator?: string;
    dataCode?: string;
    spillPayload?: { prefix: string; repeatByte: string; repeatCount: number; suffix: string };
  }[];
};
const initialized = {
  protocolVersion: 'adf.rpc/v1',
  irVersion: 'wf.ir/v1',
  driverVersion: '0.1.0',
  dataDir: '/data',
  maxFrameBytes: 1024,
  capabilities: {
    blobStaging: true,
    preview: true,
    durableExecution: false,
    controlledCompare: false,
    productionFork: false,
  },
};

describe('NDJSON and RPC', () => {
  it('runs the portable fixture vectors against injected handler', async () => {
    const server = new RpcServer({
      async handle(method) {
        if (method === 'initialize') {
          return initialized;
        }
        if (method === 'submit') {
          throw new RpcFault('idempotency_conflict');
        }
        return fixtures.vectors.find(
          vector =>
            method === (vector.request as { method?: string } | undefined)?.method && vector.result,
        )?.result;
      },
    });
    for (const vector of fixtures.vectors) {
      if (!vector.request) {
        continue;
      }
      const response = await server.dispatch(vector.request);
      if (vector.errorCode !== undefined) {
        expect(response, vector.name).toMatchObject({ error: { code: vector.errorCode } });
      } else if (vector.resultFields) {
        expect(Object.keys((response as { result: object }).result)).toStrictEqual(
          vector.resultFields,
        );
      } else {
        expect(response).toMatchObject({ result: vector.result });
      }
    }
    expect(server.maxFrameBytes).toBe(1024);
  });

  it('verifies the event spill vector against the actual UTF-8 payload', () => {
    const vector = fixtures.vectors.find(vector => vector.name === 'event_cursor_spill')!;
    const payload = vector.spillPayload!;
    const bytes = Buffer.from(
      payload.prefix + payload.repeatByte.repeat(payload.repeatCount) + payload.suffix,
    );
    const spill = (
      vector.result as {
        events: { eventSeq: number; kind: string; blobDigest: string; byteLength: number }[];
      }
    ).events[0]!;
    expect(JSON.parse(bytes.toString())).toMatchObject({
      eventSeq: spill.eventSeq,
      kind: spill.kind,
    });
    expect(bytes.length).toBe(spill.byteLength);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(spill.blobDigest);
    expect(bytes.length).toBeGreaterThan(1024);
  });

  it('reserves worst-case spill frame space before every dispatch and bounds rejection IDs', async () => {
    let calls = 0;
    const server = new RpcServer({
      async handle(method) {
        if (method === 'initialize') {
          return initialized;
        }
        calls += 1;
        return { accepted: true };
      },
    });
    await server.dispatch(fixtures.vectors.find(vector => vector.name === 'initialize')!.request);
    const spill = {
      oversized: true,
      blobDigest: '0'.repeat(64),
      byteLength: Number.MAX_SAFE_INTEGER,
    };
    const message = { jsonrpc: '2.0', id: 'x', method: 'inspect' };
    const largestId = 1024 - encodeFrame({ jsonrpc: '2.0', id: '', result: spill }).length;
    message.id = 'x'.repeat(largestId);
    expect(await server.dispatch(message)).toMatchObject({
      id: message.id,
      result: { accepted: true },
    });
    expect(calls).toBe(1);
    message.id += 'x';
    expect(await server.dispatch(message)).toMatchObject({
      id: message.id,
      error: { code: -32600, data: { code: 'frame_too_large' } },
    });
    expect(calls).toBe(1);
    message.id = 'x'.repeat(1024 - encodeFrame({ ...message, id: '' }).length);
    expect(encodeFrame(message).length).toBe(1024);
    const response = await server.dispatch(message);
    expect(response).toMatchObject({
      id: null,
      error: { code: -32600, data: { code: 'frame_too_large' } },
    });
    expect(encodeFrame(response).length).toBeLessThanOrEqual(1024);
    expect(calls).toBe(1);
  });

  it('discards a too-large line once across fragments then recovers', () => {
    const decoder = new NdjsonDecoder(1024);
    const oversized = fixtures.vectors.find(vector => vector.name === 'oversized_frame')!;
    const bytes = Buffer.from(oversized.repeatByte!.repeat(oversized.repeatCount!));
    expect([...decoder.push(bytes.subarray(0, 500))]).toStrictEqual([]);
    expect([...decoder.push(bytes.subarray(500))]).toMatchObject([
      { fault: { rpcError: { code: -32600, data: { code: 'frame_too_large' } } } },
    ]);
    expect([...decoder.push(Buffer.from('discarded\n{"next":true}\n'))]).toStrictEqual([
      { value: { next: true } },
    ]);
  });

  it('bounds UTF-8 bytes in both directions and parses split multibyte characters', () => {
    const frame = encodeFrame({ value: '你好' });
    const decoder = new NdjsonDecoder(frame.length);
    expect([...decoder.push(frame.subarray(0, 12))]).toStrictEqual([]);
    expect([...decoder.push(frame.subarray(12))]).toStrictEqual([{ value: { value: '你好' } }]);
    expect(() => encodeFrame({ value: '你好' }, frame.length - 1)).toThrow('frame_too_large');
  });

  it('rejects malformed UTF-8 and malformed JSON', () => {
    const decoder = new NdjsonDecoder();
    expect([...decoder.push(Buffer.from([255, 10, 123, 10]))]).toMatchObject([
      { fault: { rpcError: { code: -32700 } } },
      { fault: { rpcError: { code: -32700 } } },
    ]);
  });

  it('applies negotiated limit to further lines in the same chunk and bounds output', async () => {
    const request = fixtures.vectors.find(vector => vector.name === 'initialize')!.request;
    const lines = Buffer.concat([
      encodeFrame(request),
      Buffer.from(`${'x'.repeat(1024)}\n`),
      encodeFrame({ jsonrpc: '2.0', id: 7, method: 'inspect' }),
    ]);
    const responses: RpcResponse[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        responses.push(JSON.parse(chunk.toString()));
        callback();
      },
    });
    const server = new RpcServer({
      async handle(method) {
        return method === 'initialize' ? initialized : { oversized: 'x'.repeat(1024) };
      },
    });
    await new StdioRpcTransport(server, Readable.from([lines]), output).serve();
    expect(responses).toHaveLength(3);
    expect(responses[0]).toMatchObject({ result: initialized });
    expect(responses[1]).toMatchObject({
      error: { code: -32600, data: { code: 'frame_too_large' } },
    });
    expect(responses[2]).toMatchObject({
      error: { code: -32600, data: { code: 'frame_too_large' } },
    });
  });
});

it('keeps native extensions opt-in and never accepts a write notification', async () => {
  let calls = 0;
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'test', version: '1', language: 'typescript' },
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      maxFrameBytes: 1024,
    },
  };
  const old = new RpcServer({
    async handle() {
      return initialized;
    },
  });
  const mutation = { jsonrpc: '2.0', id: 2, method: 'native.submit' };
  await old.dispatch(init);
  expect(await old.dispatch(mutation)).toMatchObject({ error: { code: -32601 } });
  const opted = new RpcServer({
    extensionMethods: { 'native.submit': 'write' },
    async handle(method) {
      if (method === 'initialize') return initialized;
      calls++;
      return { accepted: true };
    },
  });
  expect(await opted.dispatch(mutation)).toMatchObject({ error: { code: -32001 } });
  await opted.dispatch(init);
  expect(await opted.dispatch({ jsonrpc: '2.0', method: 'native.submit' })).toMatchObject({
    error: { code: -32600 },
  });
  expect(calls).toBe(0);
  expect(await opted.dispatch(mutation)).toMatchObject({ result: { accepted: true } });
  expect(calls).toBe(1);
});
