import type { ArtifactRef, Binding } from '@adf/kernel';
import {
  computeBindingDigest,
  type ExecutionCapabilities,
  type PluginCompileInput,
} from '@adf/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { routerPlugin } from '../src/index.js';
import { router, routerConfig } from './fixtures/workflow.js';

const unsupported = () => {
  throw new Error('Unexpected execution capability');
};
const capabilities: ExecutionCapabilities = {
  runId: 'run',
  attemptId: 'attempt',
  runMode: 'debug',
  workspaceDir: '',
  abortSignal: new AbortController().signal,
  readBlobBytes: async () => unsupported(),
  readBlobUtf8: async () => unsupported(),
  putBlobBytes: async () => unsupported(),
  putBlobFromWorkspace: async () => unsupported(),
  materializeBlobToWorkspace: async () => unsupported(),
  runManagedProcess: async () => unsupported(),
  allocateArtifactPointer: unsupported,
  lookupAttemptAttribution: unsupported,
  resolveVerifiedEvalManifest: async () => unsupported(),
};

function input(
  config: Readonly<Record<string, unknown>>,
  value: unknown,
  bindings: readonly Binding[] = [],
): PluginCompileInput {
  return {
    nodeId: 'route',
    runner: { id: 'builtin:router', version: 1 },
    config,
    parameters: { route: { score: value } },
    bindings,
    bindingDigest: computeBindingDigest(bindings),
    outputsSpec: {},
    outcomes: ['pass', 'reject'],
    resolvedAssets: {},
    runMode: 'debug',
  };
}

function ruleConfig(op: string, value: unknown, extra: Readonly<Record<string, unknown>> = {}) {
  return { ...routerConfig, rules: [{ op, value, outcome: 'pass' }], ...extra };
}

async function execute(
  config: Readonly<Record<string, unknown>>,
  value: unknown,
  bindings: readonly Binding[] = [],
  execution = capabilities,
) {
  return routerPlugin.execute(routerPlugin.compile(input(config, value, bindings)), execution);
}

function ref(kind: ArtifactRef['kind']): ArtifactRef {
  return {
    id: 'artifact',
    version: 1,
    digest: 'a'.repeat(64),
    kind,
    parents: [],
    producerAttemptId: null,
  };
}

describe('builtin:router@1', () => {
  it.each([
    ['eq', 2, 2],
    ['neq', 2, 3],
    ['in', ['a', 'b'], 'b'],
    ['gt', 2, 3],
    ['gte', 2, 2],
    ['lt', 2, 1],
    ['lte', 2, 2],
  ])('routes %s in declared order', async (op, operand, actual) => {
    const config = ruleConfig(op, operand);
    expect(routerPlugin.validateConfig(config, { node: router(config) })).toStrictEqual([]);
    expect(await execute(config, actual)).toStrictEqual({
      status: 'succeeded',
      outcome: 'pass',
      outputs: {},
    });
  });

  it('uses first match and default with frozen parameter', async () => {
    const config = {
      ...routerConfig,
      rules: [
        { op: 'gt', value: 1, outcome: 'pass' },
        { op: 'gt', value: 0, outcome: 'reject' },
      ],
    };
    const frozenInput = input(config, 2);
    const compiled = routerPlugin.compile(frozenInput);
    expect(compiled.payload.parameter).toBe(2);
    expect(await routerPlugin.execute(compiled, capabilities)).toStrictEqual({
      status: 'succeeded',
      outcome: 'pass',
      outputs: {},
    });
    expect(await execute(ruleConfig('eq', 2), 1)).toStrictEqual({
      status: 'succeeded',
      outcome: 'reject',
      outputs: {},
    });
  });

  it.each([undefined, null, NaN, Infinity, '2', {}, []])(
    'uses missing strategy for invalid value %s',
    async actual => {
      expect(await execute(ruleConfig('gt', 1), actual)).toStrictEqual({
        status: 'failed',
        error: 'router_missing_or_invalid_value',
      });
      expect(
        await execute(ruleConfig('gt', 1, { onMissing: { outcome: 'reject' } }), actual),
      ).toStrictEqual({ status: 'succeeded', outcome: 'reject', outputs: {} });
    },
  );

  it('does not traverse prototype properties', async () => {
    const config = { ...routerConfig, source: { kind: 'parameter', path: ['route', 'toString'] } };
    expect(await execute(config, 1)).toMatchObject({ status: 'failed' });
  });

  it('reads bounded JSON with declared consumer port and rejects invalid JSON or kind', async () => {
    const config = ruleConfig('eq', 'ok', {
      source: { kind: 'json_input', port: 'payload', path: ['nested', 'value'], maxBytes: 100 },
    });
    const node = {
      ...router(config),
      inputs: { payload: { kind: 'json' as const, required: true } },
    };
    expect(routerPlugin.validateConfig(config, { node })).toStrictEqual([]);
    const bindings = [{ consumerPort: 'payload', ref: ref('json') }];
    const execution = {
      ...capabilities,
      readBlobUtf8: async (digest: string, maxBytes?: number) => {
        expect(digest).toBe(bindings[0]!.ref.digest);
        expect(maxBytes).toBe(100);
        return '{"nested":{"value":"ok"}}';
      },
    };
    expect(await execute(config, null, bindings, execution)).toMatchObject({ outcome: 'pass' });
    expect(
      await execute(config, null, bindings, {
        ...execution,
        readBlobUtf8: async () => 'invalid JSON',
      }),
    ).toMatchObject({ status: 'failed' });
    expect(
      await execute(config, null, [{ consumerPort: 'payload', ref: ref('file') }], execution),
    ).toMatchObject({ status: 'failed' });
  });

  it('routes metric and hard-gate facts from eval-report input', async () => {
    const artifact: ArtifactRef = {
      ...ref('eval-report'),
      evalReport: {
        candidatePointer: { id: 'candidate', version: 1, digest: 'b'.repeat(64) },
        generatorEnvelopeDigest: 'c'.repeat(64),
        evaluator: { id: 'eval', version: 1, envelopeDigest: 'd'.repeat(64) },
        evalSpecDigest: 'e'.repeat(64),
        hardGatePassed: true,
        metrics: { latency: 15 },
      },
    };
    const bindings = [{ consumerPort: 'report', ref: artifact }];
    for (const config of [
      ruleConfig('lte', 15, { source: { kind: 'eval_metric', port: 'report', metric: 'latency' } }),
      ruleConfig('eq', true, { source: { kind: 'eval_hard_gate', port: 'report' } }),
    ]) {
      const node = {
        ...router(config),
        inputs: { report: { kind: 'eval-report' as const, required: true } },
      };
      expect(routerPlugin.validateConfig(config, { node })).toStrictEqual([]);
      expect(await execute(config, null, bindings)).toMatchObject({ outcome: 'pass' });
    }
    expect(
      await execute(
        ruleConfig('eq', 1, { source: { kind: 'eval_metric', port: 'report', metric: 'missing' } }),
        null,
        bindings,
      ),
    ).toMatchObject({ status: 'failed' });
  });

  it.each([
    { rules: [{ op: 'unsupported', value: 2, outcome: 'pass' }] },
    { rules: [{ op: 'gt', value: Infinity, outcome: 'pass' }] },
    { rules: [{ op: 'gt', value: '2', outcome: 'pass' }] },
    { rules: [{ op: 'in', value: 'x', outcome: 'pass' }] },
    { rules: [{ op: 'eq', value: [], outcome: 'pass' }] },
    { rules: [{ op: 'eq', value: true, outcome: 'unknown' }] },
    { defaultOutcome: 'unknown' },
    { onMissing: { outcome: 'unknown' } },
    { source: { kind: 'json_input', port: 'absent', path: [] } },
    { source: { kind: 'parameter', path: 'route.score' } },
  ])('rejects malformed configuration %j', overrides => {
    const config = { ...routerConfig, ...overrides };
    expect(routerPlugin.validateConfig(config, { node: router(config) }).length).toBeGreaterThan(0);
  });

  it('rejects wrong input kind, excessive JSON byte limits, and output declarations', () => {
    const config = ruleConfig('eq', 'ok', {
      source: { kind: 'json_input', port: 'payload', path: [], maxBytes: 4 * 1024 * 1024 + 1 },
    });
    const node = {
      ...router(config),
      inputs: { payload: { kind: 'json' as const, required: true } },
      outputs: { result: { kind: 'file' as const } },
    };
    expect(
      routerPlugin.validateConfig(config, { node }).map(diagnostic => diagnostic.path),
    ).toStrictEqual(['outputs', 'source']);
    const metric = ruleConfig('eq', 1, {
      source: { kind: 'eval_metric', port: 'payload', metric: 'metric' },
    });
    expect(
      routerPlugin.validateConfig(metric, { node }).map(diagnostic => diagnostic.path),
    ).toStrictEqual(['outputs', 'source']);
  });
});
