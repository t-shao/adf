import { type ArtifactRef, computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import {
  computeBindingDigest,
  type EvaluationMeasurement,
  type Evaluator,
  type ExecutionCapabilities,
} from '@adf/plugin-sdk';
import { expect, it, vi } from 'vitest';
import { resolveRunnerRole } from '../src/host/runner-policy.js';
import { createEvaluatorPlugin } from '../src/plugins/evaluator.js';

const candidate: ArtifactRef = {
  id: 'fixture-no-os',
  version: 1,
  digest: digest('candidate'),
  kind: 'file',
  producerAttemptId: 'generate',
  parents: [],
};
const runner = { id: 'quality-cost', version: 2 };
const config = {
  candidatePort: 'sample',
  reportOutputPort: 'facts',
  evalSpecDigest: digest('workload'),
  passOutcome: 'valid',
  failOutcome: 'invalid',
};
const node: ExecStepNode = {
  kind: 'exec',
  runner,
  inputs: { sample: { kind: 'file', required: true } },
  outputs: { facts: { kind: 'eval-report' } },
  outcomes: ['valid', 'invalid'],
  config,
};
const stopped = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  durationMs: 1,
  stdoutPreview: '',
  stderrPreview: '',
};
const scores = { hardGatePassed: true, metrics: { quality: 97, cost: 2, latency: 12 } };

function fixture(measurement: EvaluationMeasurement) {
  const measure = vi.fn<Evaluator['measure']>(async () => measurement);
  const collect = vi.fn<Evaluator['collect']>(async (_input, _process, reader) => {
    expect(Object.keys(reader).sort()).toEqual(['putBlobFromWorkspace', 'readBlobUtf8']);
    return measurement;
  });
  const plugin = createEvaluatorPlugin({ ...runner, measure, collect });
  const bindings = [{ consumerPort: 'sample', ref: candidate }];
  const envelope = plugin.compile({
    nodeId: 'evaluate',
    runMode: 'debug',
    runner,
    config,
    parameters: {},
    bindings,
    bindingDigest: computeBindingDigest(bindings),
    outputsSpec: node.outputs,
    outcomes: node.outcomes,
    resolvedAssets: {},
  });
  const publish = vi.fn(async (bytes: Uint8Array) => ({
    digest: digest(JSON.parse(Buffer.from(bytes).toString())),
    byteLength: bytes.length,
  }));
  const capabilities = {
    attemptId: 'evaluate',
    lookupAttemptAttribution: (id: string) =>
      id === 'generate' ? { envelopeDigest: digest('generator') } : undefined,
    resolveVerifiedEvalManifest: async () => ({ metric: 'quality' }),
    allocateArtifactPointer: (id: string, hash: string) => ({ id, version: 1, digest: hash }),
    putBlobBytes: publish,
  } as unknown as ExecutionCapabilities;
  return { plugin, measure, collect, envelope, capabilities, publish };
}

it('publishes attributed facts for a second evaluator and recovers without measuring twice', async () => {
  const { plugin, envelope, capabilities, measure, collect } = fixture({
    ...scores,
    ...{ decision: 'accept', evaluator: { id: 'fake' } },
  });
  expect(resolveRunnerRole(runner, {})).toBeUndefined();
  expect(plugin.validateConfig(config, { node })).toEqual([]);
  const result = await plugin.execute(envelope, capabilities);
  expect(result.status).toBe('succeeded');
  if (result.status !== 'succeeded') throw new Error(result.error);
  const report = result.outputs.facts!;
  expect(report.producerAttemptId).toBe('evaluate');
  expect(report.evalReport).toEqual({
    ...scores,
    candidatePointer: { id: candidate.id, version: 1, digest: candidate.digest },
    generatorEnvelopeDigest: digest('generator'),
    evalSpecDigest: config.evalSpecDigest,
    evaluator: { ...runner, envelopeDigest: envelope.envelopeDigest },
  });
  expect(report.digest).toBe(digest(report.evalReport));
  expect(await plugin.collectResult!(envelope, stopped, capabilities)).toEqual(result);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(collect).toHaveBeenCalledTimes(1);
});

it('distinguishes verifier failure from measured hard failure', async () => {
  const { plugin, envelope, capabilities, collect, publish } = fixture({
    hardGatePassed: false,
    metrics: {},
    failureCategory: 'correctness_failed',
  });
  expect(
    await plugin.collectResult!(envelope, { ...stopped, timedOut: true }, capabilities),
  ).toMatchObject({ status: 'failed' });
  expect(collect).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(await plugin.execute(envelope, capabilities)).toMatchObject({
    status: 'succeeded',
    outcome: 'invalid',
    outputs: { facts: { evalReport: { hardGatePassed: false } } },
  });
});

it.each([
  { ...scores, metrics: { quality: NaN } },
  { ...scores, metrics: { latency: 1 } },
  { ...scores, failureCategory: 'other' as const },
  { ...scores, diagnosticsRelativePath: '../private' },
])('refuses invalid observations before publishing %#', async measurement => {
  const { plugin, envelope, capabilities, publish } = fixture(measurement);
  expect(await plugin.execute(envelope, capabilities)).toMatchObject({ status: 'failed' });
  expect(publish).not.toHaveBeenCalled();
});

it('allows one completion route while preserving a negative correctness result', async () => {
  const { plugin, envelope, capabilities } = fixture({ hardGatePassed: false, metrics: {} });
  const shared = { ...config, passOutcome: 'ok', failOutcome: 'ok' };
  expect(
    plugin.validateConfig(shared, { node: { ...node, config: shared, outcomes: ['ok'] } }),
  ).toEqual([]);
  const bindings = envelope.inputs;
  const compiled = plugin.compile({
    nodeId: 'evaluate',
    runMode: 'debug',
    runner,
    config: shared,
    parameters: {},
    bindings,
    bindingDigest: computeBindingDigest(bindings),
    outputsSpec: node.outputs,
    outcomes: ['ok'],
    resolvedAssets: {},
  });
  expect(await plugin.execute(compiled, capabilities)).toMatchObject({
    status: 'succeeded',
    outcome: 'ok',
    outputs: { facts: { evalReport: { hardGatePassed: false } } },
  });
});
