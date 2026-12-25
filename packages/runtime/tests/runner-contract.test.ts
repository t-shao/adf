import type { ExecStepNode } from '@adf/kernel';
import {
  computeBindingDigest,
  computeEnvelopeDigest,
  type PluginCompileInput,
  validCompiledEnvelope,
} from '@adf/plugin-sdk';
import { expect, it } from 'vitest';
import {
  generatorOptions,
  resolveRunnerRole,
  reviewAgent,
  validateRunnerCredentials,
} from '../src/host/runner-policy.js';
import { agentAdapter, bindToolchains } from '../src/plugins/agent-adapters.js';
import { PluginRegistry } from '../src/plugins/registry.js';

const grants = { codex: { executable: '/fixture' } };
const registry = new PluginRegistry();

it.each(['shell-exec', 'codex', 'agy'])(
  'validates and deterministically compiles %s@1 without a host process',
  id => {
    const runner = { id, version: 1 };
    const plugin = registry.get(runner);
    const config = {
      successOutcome: 'ok',
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate' } },
      ...(id === 'shell-exec'
        ? { executable: 'node', args: [] }
        : {
            instructions: 'Generate a candidate',
            sandbox: generatorOptions(id, 'workspace-write', 'candidate').sandbox,
          }),
    };
    const node: ExecStepNode = {
      kind: 'exec',
      runner,
      activationMode: 'explicit',
      inputs: {},
      outputs: { candidate: { kind: 'file' } },
      config,
      outcomes: ['ok'],
    };
    expect(plugin.validateConfig(config, { node })).toEqual([]);
    expect(plugin.validateConfig({ ...config, successOutcome: 'unknown' }, { node })).not.toEqual(
      [],
    );
    const input: PluginCompileInput = {
      nodeId: 'generate',
      runner,
      config,
      runMode: 'debug',
      parameters: {},
      bindings: [],
      bindingDigest: computeBindingDigest([]),
      outputsSpec: node.outputs,
      outcomes: node.outcomes,
      resolvedAssets: {},
      frozenToolchainFacts: {
        codexVersion: 'fixture',
        agyVersion: 'fixture',
        agentIsolation: 'fixture-agent-no-os',
      },
    };
    const original = structuredClone(input);
    const envelope = plugin.compile(input);
    expect(input).toEqual(original);
    expect(envelope).toEqual(plugin.compile(original));
    expect(envelope.plugin).toEqual(runner);
    expect(validCompiledEnvelope(envelope)).toBe(true);
    const { envelopeDigest, ...body } = envelope;
    expect(envelopeDigest).toBe(computeEnvelopeDigest(body));
    if (id !== 'shell-exec') {
      expect(envelope.toolPermissions?.[id]).toMatchObject({ isolation: 'fixture-agent-no-os' });
      expect(() => plugin.compile({ ...input, frozenToolchainFacts: {} })).toThrow(/version/);
    }
    if (id === 'agy') {
      const loginProfile = '11111111-1111-4111-8111-111111111111';
      const profile = { ...config, loginProfile };
      expect(plugin.validateConfig(profile, { node })).toEqual([]);
      for (const conflict of [
        { browserLogin: true },
        { mode: 'auto' },
        { settings: { permissions: {} } },
      ])
        expect(plugin.validateConfig({ ...profile, ...conflict }, { node })).not.toEqual([]);
      for (const agentIsolation of ['none', 'fixture-agent-no-os', 'bubblewrap-landlock']) {
        expect(() =>
          plugin.compile({
            ...input,
            config: profile,
            frozenToolchainFacts: { agyVersion: 'fixture', agentIsolation },
          }),
        ).toThrow(/Seatbelt/);
      }
      for (const agentIsolation of ['seatbelt', 'bubblewrap']) {
        const facts = { agyVersion: 'fixture', agentIsolation };
        const approved = { ...input, config: profile, frozenToolchainFacts: facts };
        expect(() => plugin.compile({ ...approved, runMode: 'production' })).toThrow(/Seatbelt/);
        expect(() =>
          plugin.compile({
            ...approved,
            frozenToolchainFacts: { ...facts, agyReadRoots: '["/fixture"]' },
          }),
        ).toThrow(/extra read roots/);
        const bound = plugin.compile(approved);
        expect(bound.toolPermissions?.agy).toMatchObject({
          loginProfile,
          isolation: agentIsolation,
          readRoots: [],
        });
        expect(bound.payload.settingsDigest).not.toBe(envelope.payload.settingsDigest);
        expect(bound).toEqual(plugin.compile(structuredClone(approved)));
      }
    }
  },
);

it('resolves exact versions and keeps registration independent of owner admission', () => {
  const codex = { id: 'codex', version: 1 };
  const agy = { id: 'agy', version: 1 };
  expect(resolveRunnerRole(codex, {})).toBeUndefined();
  expect(resolveRunnerRole(codex, grants)).toBe('agent');
  expect(resolveRunnerRole({ id: 'shell-exec', version: 1 }, {})).toBe('command');
  expect(resolveRunnerRole({ id: 'shell-evaluator', version: 1 }, grants)).toBe('evaluator');
  expect(agentAdapter(agy)?.plugin).toBe(registry.get(agy));
  expect(resolveRunnerRole(agy, grants)).toBeUndefined();
  expect(resolveRunnerRole(agy, { agy: { executable: '/fixture' } })).toBe('agent');
  expect(
    resolveRunnerRole({ id: 'agy', version: 2 }, { agy: { executable: '/fixture' } }),
  ).toBeUndefined();
  expect(resolveRunnerRole({ id: 'builtin:router', version: 1 }, grants)).toBeUndefined();
  expect(() => generatorOptions('agy', 'read-only', 'candidate')).toThrow();
  expect(generatorOptions('codex', 'read-only', 'candidate')).toEqual({
    runner: codex,
    sandbox: 'read-only',
    outputSpec: { fromLastMessage: true },
  });
  const next = { ...registry.get(codex), version: 2 };
  const custom = new PluginRegistry([next]);
  expect(PluginRegistry.withCodex(next).get(next)).toBe(next);
  expect(PluginRegistry.withCodex(next).get(agy)).toBe(registry.get(agy));
  expect(() => agentAdapter(next)).toThrow(/Unsupported agent version/);
  expect(custom.get(next)).toBe(next);
  expect(resolveRunnerRole(next, grants)).toBeUndefined();
  expect(() => registry.get(next)).toThrow(/Unknown plugin/);
  expect(() => new PluginRegistry([next, next])).toThrow(/Duplicate plugin/);
  expect(reviewAgent({ kind: 'agent_execution', runner: codex })?.id).toBe('codex');
  expect(reviewAgent({ kind: 'agent_execution', runner: agy })).toEqual(agy);
});

it('rejects missing, disabled and mixed agent grants before dispatch', () => {
  const credentials = { codex: { OPENAI_API_KEY: 'fixture' } };
  expect(() => validateRunnerCredentials(credentials, grants)).not.toThrow();
  expect(() => validateRunnerCredentials(credentials, {})).toThrow();
  expect(() => validateRunnerCredentials({}, grants)).toThrow();
  expect(() => validateRunnerCredentials({ agy: { AGY_HOME: 'fixture' } }, grants)).toThrow();
  expect(() =>
    validateRunnerCredentials({ ...credentials, agy: { GEMINI_API_KEY: 'fixture' } }, grants),
  ).toThrow();
});

it('refuses unregistered toolchains and unsupported grants before launch', () => {
  expect(() => bindToolchains({ unknown: {} })).toThrow(/Unknown agent/);
  expect(() => bindToolchains()({ id: 'codex', version: 1 })?.probe('codex', false)).toThrow(
    /Untrusted/,
  );
  expect(() =>
    validateRunnerCredentials(
      { agy: { AGY_HOME: 'fixture' } },
      { agy: { executable: '/fixture' } },
    ),
  ).not.toThrow();
  expect(() => validateRunnerCredentials({}, { other: { executable: '/fixture' } })).toThrow(
    /Unsupported/,
  );
  expect(reviewAgent({ kind: 'agent_execution' })).toBeUndefined();
  expect(
    reviewAgent({ kind: 'agent_execution', runner: { id: 'codex', version: 2 } }),
  ).toBeUndefined();
});
