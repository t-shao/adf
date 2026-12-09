import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvents, canonicalJson, computeCanonicalDigest, initRun } from '@adf/kernel';
import { expect, it } from 'vitest';
import { loadHostPolicy, normalizeDebugCredentials } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { preLoopWorkflow } from './fixtures/compare-workflow.js';

it('normalizes legacy keys only to Codex and keeps structured adapter credentials separate', () => {
  expect(
    normalizeDebugCredentials({
      CODEX_HOME: '/fixture',
      OPENAI_API_KEY: 'codex',
      AGY_HOME: '/ignored',
      PATH: '/ignored',
    }),
  ).toStrictEqual({ codex: { CODEX_HOME: '/fixture', OPENAI_API_KEY: 'codex' } });
  expect(
    normalizeDebugCredentials({
      codex: { OPENAI_API_KEY: 'codex', AGY_HOME: '/ignored' },
      agy: { AGY_HOME: '/agy', GEMINI_API_KEY: 'agy', OPENAI_API_KEY: 'ignored' },
    }),
  ).toStrictEqual({
    codex: { OPENAI_API_KEY: 'codex' },
    agy: { AGY_HOME: '/agy', GEMINI_API_KEY: 'agy' },
  });
});

it('rejects malformed or overbroad policy files without printing credential values', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-policy-'));
  const path = join(directory, 'policy.json');
  try {
    for (const policy of [
      null,
      { trustedExecution: true },
      { trustedExecution: [{ runner: { id: 'shell-exec', version: 1 }, nodeDigest: '*' }] },
      { trustedExecution: [], trustedEvaluators: ['not-a-digest'] },
      { trustedExecution: [], debugCredentials: { OPENAI_API_KEY: 'secret-fixture' } },
      { trustedExecution: [], debugCredentials: { shell: { OPENAI_API_KEY: 'secret-fixture' } } },
      { trustedExecution: [], debugCredentials: { codex: { PATH: 'secret-fixture' } } },
      { trustedExecution: [], debugCredentials: { codex: { OPENAI_API_KEY: 123 } } },
      { trustedExecution: [], allowTrustedExecution: true },
    ]) {
      writeFileSync(path, JSON.stringify(policy));
      expect(() => loadHostPolicy(path)).toThrow(
        /^Invalid (host execution policy|adapter debug credentials)$/,
      );
    }
    writeFileSync(path, '{');
    expect(() => loadHostPolicy(path)).toThrow('Unable to read host policy JSON');
    writeFileSync(
      path,
      JSON.stringify({
        trustedExecution: [],
        debugCredentials: { codex: { OPENAI_API_KEY: 'fixture' } },
      }),
    );
    expect(loadHostPolicy(path).debugCredentials).toStrictEqual({
      codex: { OPENAI_API_KEY: 'fixture' },
      agy: {},
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('binds the complete node and verifier digest and does not reload the policy mid-run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-policy-bindings-'));
  try {
    const blobs = new BlobStore(join(directory, 'data'));
    const verifier = await blobs.putBytes(Buffer.from('fixture verifier'));
    const tests = await blobs.putBytes(Buffer.from('[]'));
    const manifest = await blobs.putBytes(
      Buffer.from(
        canonicalJson({
          verifierDigest: verifier.digest,
          testSetDigest: tests.digest,
          referenceOutputDigest: tests.digest,
          toolchain: { version: 'fixture' },
          compilerArgs: [],
          metric: 'score',
          direction: 'maximize',
          aggregation: 'single',
        }),
      ),
    );
    const workflow = preLoopWorkflow(manifest.digest, 10);
    const initial = initRun(
      {
        runId: 'source',
        runMode: 'debug',
        bundle: workflow,
        entryArtifacts: {},
        parameters: {},
      },
      { now: '2026-01-01T00:00:00Z' },
    );
    expect(initial.outcome.accepted).toBe(true);
    const facts = applyEvents(null, initial.events);
    const body = Object.values(workflow.graphs).find(graph => graph.nodes.E)!;
    const evaluator = body.nodes.E!;
    if (evaluator.kind !== 'exec') {
      throw new Error('Expected evaluator node');
    }
    const trustedExecution = [
      { runner: evaluator.runner, nodeDigest: computeCanonicalDigest(evaluator) },
    ];
    const path = join(directory, 'policy.json');
    writeFileSync(path, JSON.stringify({ trustedExecution, trustedEvaluators: [verifier.digest] }));
    const loaded = loadHostPolicy(path);
    expect(loaded.policy(facts, 'E', blobs)).toStrictEqual({
      permissionPolicy: { trustedExecution: true },
    });
    writeFileSync(path, JSON.stringify({ trustedExecution, trustedEvaluators: [] }));
    expect(loadHostPolicy(path).policy(facts, 'E', blobs)).toStrictEqual({});
    expect(loaded.policy(facts, 'E', blobs)).toStrictEqual({
      permissionPolicy: { trustedExecution: true },
    });
    expect(loaded.policy(facts, 'G', blobs)).toStrictEqual({});
    const conflicting = {
      ...facts,
      bundle: {
        ...facts.bundle,
        graphs: {
          ...facts.bundle.graphs,
          conflict: {
            ...body,
            nodes: {
              ...body.nodes,
              E: {
                ...evaluator,
                config: {
                  ...evaluator.config,
                  timeoutMs: 1,
                },
              },
            },
          },
        },
      },
    };
    expect(loaded.policy(conflicting, 'E', blobs)).toStrictEqual({});
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
