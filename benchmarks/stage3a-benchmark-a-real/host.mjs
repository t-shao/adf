import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RpcClient } from '../../packages/cli/dist-archive/legacy-entry.js';

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function connect(dataDir, args = []) {
  const bin = fileURLToPath(new URL('../../packages/cli/dist-archive/legacy-bin.js', import.meta.url));
  const child = spawn(process.execPath, [bin, 'serve-stdio', '--data-dir', dataDir, ...args]);
  const exit = new Promise(resolve => child.once('close', resolve));
  const client = new RpcClient(child);
  const call = async (method, params) => {
    const response = await client.call(method, params);
    if ('error' in response) throw new Error(JSON.stringify(response.error));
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
      clientInfo: { name: 'benchmark-a', version: '1', language: 'javascript' },
    });
    assert.equal(init.protocolVersion, 'adf.rpc/v1');
    return { call, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function put(call, content) {
  const bytes = Buffer.from(content);
  const stored = await call('blob.put', { contentBase64: bytes.toString('base64') });
  assert.equal(stored.digest, digest(bytes));
  return stored.digest;
}

export async function get(call, digestValue) {
  const stored = await call('blob.get', { digest: digestValue, inlineBase64: true });
  const bytes = Buffer.from(stored.contentBase64, 'base64');
  assert.equal(bytes.length, stored.byteLength);
  assert.equal(digest(bytes), digestValue);
  return bytes;
}

export async function advanceRounds(call, runId, limit) {
  const previews = [];
  for (let poll = 0; poll < 60_000; poll++) {
    const state = await call('inspect', { runId });
    if (state.run.status === 'completed') {
      assert.equal(previews.length, limit);
      return { state, previews };
    }
    assert.notEqual(state.run.status, 'failed', JSON.stringify(state.waitingReasons));
    const waiting = state.waitingReasons.find(reason => reason.code === 'awaiting_submit');
    if (waiting) {
      assert(previews.length < limit, 'Unexpected extra iteration');
      const preview = await call('preview', {
        mode: 'activation',
        runId,
        targetActivationId: waiting.activationId,
      });
      assert.equal(preview.status, 'compiled');
      previews.push(preview.envelopeDigest);
      await call('submit', {
        runId,
        actorId: 'benchmark',
        idempotencyKey: waiting.activationId,
        targetActivationId: waiting.activationId,
        expectedEnvelopeDigest: preview.envelopeDigest,
      });
    } else {
      await setTimeout(50);
    }
  }
  throw new Error('Benchmark did not complete');
}

export async function readEvents(call, runId) {
  const events = [];
  let cursor = 0;
  for (;;) {
    const page = await call('events', { runId, afterEventSeq: cursor, limit: 25 });
    events.push(...page.events);
    assert(page.nextCursor >= cursor);
    cursor = page.nextCursor;
    if (!page.hasMore) {
      assert.equal(cursor, page.headEventSeq);
      return events;
    }
  }
}
