import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import type { EventsResult, InspectRunResult, PreviewResult } from '@adf/protocol';
import { expect } from 'vitest';
import {
  computeCanonicalDigest,
  type KernelEvent,
  type WorkflowBundle,
} from '../../../kernel/src/index.js';
import { parseCli, RpcClient } from '../../src/index.js';
import { openFixtureRpc } from './offline-rpc.js';

export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function policyFile(path: string, bundles: readonly WorkflowBundle[], verifier: string) {
  writeFileSync(
    path,
    JSON.stringify({
      trustedExecution: bundles.flatMap(bundle =>
        Object.values(bundle.graphs).flatMap(graph =>
          Object.values(graph.nodes).flatMap(node =>
            node.kind === 'exec'
              ? [{ runner: node.runner, nodeDigest: computeCanonicalDigest(node) }]
              : [],
          ),
        ),
      ),
      trustedEvaluators: [digest(verifier)],
      debugCredentials: {
        codex: { OPENAI_API_KEY: 'offline-fixture' },
        agy: { GOOGLE_API_KEY: 'offline-agy-fixture' },
      },
    }),
    { mode: 0o600 },
  );
}

export async function publicDriver(dataDir: string, args: string[] = [], fixture = false) {
  const connection = fixture
    ? await openFixtureRpc(parseCli(['serve-stdio', '--data-dir', dataDir, ...args]).webOptions)
    : (() => {
        const bin = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
        const child = spawn(process.execPath, [bin, 'serve-stdio', '--data-dir', dataDir, ...args]);
        const exit = new Promise(resolve => child.once('close', resolve));
        return {
          client: new RpcClient(child),
          close: async () => {
            child.stdin.end();
            expect(await exit).toBe(0);
          },
        };
      })();
  const client = connection.client;
  const raw = client.call.bind(client);
  const call = async <Result>(method: string, params: Record<string, unknown>): Promise<Result> => {
    const response = await raw(method, params);
    if ('error' in response) {
      throw new Error(JSON.stringify(response.error));
    }
    return (await client.resolveResult(response.result)) as Result;
  };
  const close = connection.close;
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'benchmark-b', version: '1', language: 'typescript' },
  });
  const inspect = (runId: string) => call<InspectRunResult>('inspect', { runId });
  const put = async (content: string) => {
    const stored = await call<{ digest: string }>('blob.put', {
      contentBase64: Buffer.from(content).toString('base64'),
    });
    expect(stored.digest).toBe(digest(content));
    return stored.digest;
  };
  const events = async (runId: string) => {
    const collected: KernelEvent[] = [];
    let cursor = 0;
    for (;;) {
      const page = await call<EventsResult>('events', { runId, afterEventSeq: cursor, limit: 25 });
      collected.push(...(page.events as KernelEvent[]));
      cursor = page.nextCursor;
      if (!page.hasMore) {
        expect(cursor).toBe(page.headEventSeq);
        return collected;
      }
    }
  };
  const wait = async (runId: string) => {
    for (let poll = 0; poll < 400; poll++) {
      const state = await inspect(runId);
      if (
        state.run.status === 'completed' ||
        state.waitingReasons.some(reason => reason.code === 'awaiting_submit')
      ) {
        return state;
      }
      if (state.run.status === 'failed') {
        throw new Error(JSON.stringify(state.waitingReasons));
      }
      await setTimeout(50);
    }
    throw new Error('No quiescent state');
  };
  const activationPreview = async (runId: string) => {
    const state = await wait(runId);
    const waiting = state.waitingReasons.find(reason => reason.code === 'awaiting_submit');
    if (!waiting || !('activationId' in waiting)) throw new Error('Missing activation');
    const preview = await call<Exclude<PreviewResult, { oversized: true }>>('preview', {
      mode: 'activation',
      runId,
      targetActivationId: waiting.activationId,
    });
    if (preview.status !== 'compiled') throw new Error(JSON.stringify(preview));
    return { activationId: waiting.activationId, preview };
  };
  const submit = async (runId: string) => {
    const { activationId, preview } = await activationPreview(runId);
    await call('submit', {
      runId,
      actorId: 'benchmark',
      idempotencyKey: activationId,
      targetActivationId: activationId,
      expectedEnvelopeDigest: preview.envelopeDigest,
    });
    return wait(runId);
  };
  return { call, raw, close, inspect, put, events, wait, activationPreview, submit };
}

export function webDiff(script: string, before: unknown, after: unknown) {
  // Exercise the actual Studio diff implementation, not a second implementation.
  const diff = script.slice(
    script.indexOf('function fieldDiff('),
    script.indexOf('function renderDiff('),
  );
  return JSON.parse(
    runInNewContext(
      `${diff}\nconst changes = []; fieldDiff(before, after, '', changes); JSON.stringify(changes);`,
      { before, after },
    ),
  );
}

export const studioScript = () =>
  readFileSync(new URL('../../src/web/static/app.js', import.meta.url), 'utf8');
