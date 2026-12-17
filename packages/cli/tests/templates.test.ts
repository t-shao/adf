import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBundle } from '@adf/kernel';
import type { InspectRunResult, MutationResult, PreviewResult } from '@adf/protocol';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import {
  fixtureHostEnabled,
  registerNumericVerifier,
  registerOfflineAgent,
} from '../../runtime/tests/fixtures/offline-host.js';
import { browserLaunchCommand, webSessionUrl } from '../src/browser.js';
import { parseCli, runConnectedRpcCommand } from '../src/legacy-entry.js';
import {
  expandTemplateConfig,
  parseTemplateYaml,
  renderTemplateYaml,
  templateIds,
} from '../src/templates/index.js';
import { openFixtureRpc } from './fixtures/offline-rpc.js';
import { policyFile } from './fixtures/public-driver.js';

const bin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
const invoke = (...args: string[]) =>
  execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8' });

describe('strict YAML template boundary', () => {
  it.each([
    'key: first\nkey: second',
    'key: !custom value',
    'key: !!timestamp 2025-01-01',
    'key: &value hello\nother: *value',
    '? [complex, key]\n: value',
    'true: yes',
    'key: .inf',
    'key: [broken',
    '---\nkey: first\n---\nkey: second',
    '%YAML 1.1\n---\nkey: yes',
  ])('rejects invalid or non-JSON YAML: %s', text => {
    expect(() => parseTemplateYaml(text)).toThrow();
  });

  it('preserves YAML 1.2 strings and block prompt', () => {
    expect(
      parseTemplateYaml('values: [yes, no, on, off, true, false]\nprompt: |\n  First\n  Second\n'),
    ).toStrictEqual({
      values: ['yes', 'no', 'on', 'off', true, false],
      prompt: 'First\nSecond\n',
    });
  });

  it('retains explicit raw bundle mode for a run ID ending in yaml', () => {
    const parsed = parseCli(['run', 'legacy.yaml', '--bundle', '{}', '--json']);
    expect(parsed.configPath).toBeUndefined();
    expect(parsed.params.runId).toBe('legacy.yaml');
    expect(parsed.params.runMode).toBe('debug');
    expect(
      parseCli(['run', 'legacy.yaml', '--bundle', '{}', '--run-mode', 'production']).params.runMode,
    ).toBe('production');
    expect(parseCli(['run', '--params', '{"runMode":"production"}']).params.runMode).toBe('debug');
  });

  it('allows explicit core tags without resolving non-JSON tags', () => {
    expect(parseTemplateYaml('value: !!str true')).toStrictEqual({ value: 'true' });
  });

  it.each(templateIds)('renders and deterministically expands %s', templateId => {
    const yaml = renderTemplateYaml(templateId);
    const expanded = expandTemplateConfig(yaml);
    expect(validateBundle(expanded.bundle).valid).toBe(true);
    expect(expanded).toStrictEqual(expandTemplateConfig(parseTemplateYaml(yaml)));
    expect(expanded.runMode).toBe('debug');
    expect(() =>
      expandTemplateConfig({ ...(parseTemplateYaml(yaml) as object), runMode: 'production' }),
    ).toThrow('runMode');
    expect(expanded.editableNodes.length).toBeGreaterThan(0);
    expect(() =>
      expandTemplateConfig({ ...(parseTemplateYaml(yaml) as object), trustedExecution: true }),
    ).toThrow('unknown field');
    expect(() =>
      expandTemplateConfig({
        ...(parseTemplateYaml(yaml) as object),
        budget: { maxIterations: 0 },
      }),
    ).toThrow('budget.maxIterations');
  });

  it('provides a real router threshold without mutating evalSpec', () => {
    const config = parseTemplateYaml(renderTemplateYaml('compiler-opt')) as Record<string, unknown>;
    const before = expandTemplateConfig(config);
    const after = expandTemplateConfig({ ...config, routerThreshold: 1 });
    expect(after.editableNodes).toContainEqual({
      graphId: 'optimization',
      nodeId: 'route',
      fields: ['routerThreshold'],
    });
    const evaluator = (expanded: typeof before) =>
      Object.values(expanded.bundle.graphs).find(graph => graph.id === 'optimization')!.nodes
        .evaluate;
    expect(evaluator(after)).toStrictEqual(evaluator(before));
    expect(after.bundle.bundleDigest).not.toBe(before.bundle.bundleDigest);
  });

  it('constructs safe fragment-based opener arguments', () => {
    const url = webSessionUrl(1234, 'token');
    expect(url).toBe('http://127.0.0.1:1234/#token=token');
    expect(browserLaunchCommand(url, 'darwin')).toStrictEqual({ executable: 'open', args: [url] });
    expect(browserLaunchCommand(url, 'linux')).toStrictEqual({
      executable: 'xdg-open',
      args: [url],
    });
  });
});

function setup(templateId: string) {
  const directory = mkdtempSync(join(tmpdir(), 'adf-template-'));
  const path = join(directory, 'adf.yaml');
  const dataDir = join(directory, 'data');
  const policy = join(directory, 'policy.json');
  const init = invoke('init', templateId, '--out', path);
  expect(init).toContain('Created');
  const config = parseTemplateYaml(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const ownerArgs = ['--data-dir', dataDir, '--policy', policy];
  const cli = (...args: string[]) => invoke(...args, ...ownerArgs);
  const machine = <Result>(...args: string[]) => JSON.parse(cli(...args, '--json')) as Result;
  const inspect = (runId: string) => machine<InspectRunResult>('inspect', runId);
  const save = () => {
    writeFileSync(path, stringify(config));
    const expanded = expandTemplateConfig(config, {
      readFile: local => readFileSync(join(directory, local)),
    });
    const verifier =
      (config.evalSpec as { verifier: { text: string } } | undefined)?.verifier.text ?? '';
    policyFile(policy, [expanded.bundle], verifier);
    return expanded;
  };
  return { directory, path, config, cli, machine, inspect, save, ownerArgs };
}

function fixtureCli(fixture: ReturnType<typeof setup>) {
  const cli = async (...args: string[]): Promise<string> => {
    if (!fixtureHostEnabled) return fixture.cli(...args);
    const options = parseCli([...args, ...fixture.ownerArgs]);
    if (!options.command || !options.method) throw new Error('Expected RPC command');
    const connection = await openFixtureRpc(options.webOptions);
    let stdout = '';
    let stderr = '';
    try {
      const code = await runConnectedRpcCommand(
        options,
        options.command,
        options.method,
        connection.client,
        undefined,
        {
          stdout: text => {
            stdout += text;
          },
          stderr: text => {
            stderr += text;
          },
        },
      );
      expect(code, stderr).toBe(0);
      return stdout;
    } finally {
      await connection.close();
    }
  };
  const machine = async <Result>(...args: string[]) =>
    JSON.parse(await cli(...args, '--json')) as Result;
  const inspect = (runId: string) => machine<InspectRunResult>('inspect', runId);
  return { cli, machine, inspect };
}

it.each(templateIds)('init %s writes a valid file and protects existing content', templateId => {
  const fixture = setup(templateId);
  try {
    expect(expandTemplateConfig(readFileSync(fixture.path, 'utf8')).templateId).toBe(templateId);
    const rejected = spawnSync(process.execPath, [bin, 'init', templateId, '--out', fixture.path], {
      encoding: 'utf8',
    });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('--force');
    expect(
      JSON.parse(invoke('init', templateId, '--out', fixture.path, '--force', '--json')),
    ).toStrictEqual({
      path: fixture.path,
      templateId,
    });
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

it('runs edited compiler YAML with a local input and explicit agent confirmation through the Driver', async () => {
  const fixture = setup('compiler-opt');
  try {
    const { directory, path, config, save } = fixture;
    const { cli, machine, inspect } = fixtureCli(fixture);
    const baseline = 'int square(int x) { return x * x; }\n';
    writeFileSync(join(directory, 'baseline.cpp'), baseline);
    const executable = join(directory, 'fake-codex');
    writeFileSync(
      executable,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi',
        'while [ "$1" != "-o" ]; do shift; done',
        'output="$2"',
        'shift 3',
        'case "$1" in *"Edited prompt"*"Edited memory"*) /bin/cat baseline > "$output";; *) exit 1;; esac',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    registerOfflineAgent(
      executable,
      'codex',
      'codex-cli fixture',
      ({ instructions, readInput }) => {
        expect(instructions).toContain('Edited prompt');
        expect(instructions).toContain('Edited memory');
        return { files: { 'codex-last-message.txt': readInput('baseline') } };
      },
    );
    registerNumericVerifier((config.evalSpec as { verifier: { text: string } }).verifier.text, {
      equality: true,
    });
    config.input = { path: 'baseline.cpp' };
    config.budget = { maxIterations: 2 };
    config.generator = {
      runner: 'codex',
      executable,
      prompt: 'Edited prompt\n',
      memories: ['Edited memory'],
      permissions: 'read-only',
    };
    const expanded = save();
    expect(expanded.blobs.some(blob => blob.localPath === 'baseline.cpp')).toBe(true);
    expect(expanded.localFiles).toStrictEqual([
      { field: 'input', path: 'baseline.cpp', digest: expanded.entryArtifacts.source.digest },
    ]);
    const args = ['--codex-executable', executable];
    const run = await machine<MutationResult>('run', path, '--run-id', 'compiler', ...args);
    expect(run.accepted).toBe(true);
    for (let iteration = 0; iteration < 2; iteration++) {
      const state = await inspect('compiler');
      const waiting = state.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
      expect(waiting, JSON.stringify(state.waitingReasons)).toBeDefined();
      expect(waiting.nodeId).toBe('generate');
      const preview = await machine<PreviewResult>(
        'preview',
        '--mode',
        'activation',
        '--run-id',
        'compiler',
        '--target-activation-id',
        waiting.activationId,
        ...args,
      );
      expect(preview).toMatchObject({
        status: 'compiled',
        envelope: { instructions: expect.stringContaining('Edited memory') },
      });
      if (!('envelopeDigest' in preview)) throw new Error('Expected compiled envelope');
      await machine(
        'submit',
        '--run-id',
        'compiler',
        '--target-activation-id',
        waiting.activationId,
        '--expected-envelope-digest',
        preview.envelopeDigest,
        ...args,
      );
    }
    const done = await inspect('compiler');
    expect(done.run.status).toBe('completed');
    expect(
      done.trajectory.loops[0]?.candidates.map(candidate => candidate.objectiveScore),
    ).toStrictEqual([1, 1]);
    expect(done.trajectory.loops[0]?.incumbent?.iteration).toBe(1);
    expect(done.outputs?.consumed?.digest).toBe(
      done.trajectory.loops[0]?.incumbent?.candidateRef.digest,
    );
    const human = await cli('inspect', 'compiler');
    expect(human).toContain('Incumbent: round 1');
    expect(human).toContain('hardGatePassed');
    expect(human).toContain('Status: completed');
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
}, 60000);

it.each([1024 * 1024 + 1, 4 * 1024 * 1024])(
  'stages a %i-byte template input and completes bug triage through a human gate',
  byteLength => {
    const fixture = setup('bug-triage');
    try {
      const { directory, path, config, cli, machine, inspect, save } = fixture;
      writeFileSync(join(directory, 'large-input.txt'), Buffer.alloc(byteLength, 65));
      config.input = { path: 'large-input.txt' };
      config.budget = { maxIterations: 2 };
      config.diagnose = {
        runner: 'shell-exec',
        command: {
          executable: '/bin/cp',
          args: ['{{input.reproduction}}', '{{output.diagnosis}}'],
        },
      };
      config.fix = {
        runner: 'shell-exec',
        command: { executable: '/bin/cp', args: ['{{input.diagnosis}}', '{{output.candidate}}'] },
      };
      save();
      const human = cli('run', '--config', path, '--run-id', 'triage', '--wait');
      expect(human).toContain('Run ID: triage');
      expect(human).toContain('awaiting_decision');
      expect(human).toContain('Next: adf gate');
      const gate = inspect('triage').openGates[0]!;
      expect(human).toContain(gate.bindingDigest);
      const resumed = cli(
        'gate',
        '--run-id',
        'triage',
        '--gate-instance-id',
        gate.gateInstanceId,
        '--binding-digest',
        gate.bindingDigest,
        '--decision-id',
        'approve',
        '--outcome',
        'pass',
        '--wait',
      );
      expect(resumed).toContain('Status: completed');
      const done = machine<InspectRunResult>('inspect', 'triage');
      expect(done.trajectory.completedOutcome).toBe('verified');
      expect(done.trajectory.loops[0]?.iterations).toHaveLength(1);
      expect(done.outputs?.candidate).toBeDefined();
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
  60000,
);

it('runs the optional compiler router threshold with a generated run ID', async () => {
  const fixture = setup('compiler-opt');
  try {
    const { config, path, save } = fixture;
    const { machine, inspect } = fixtureCli(fixture);
    registerNumericVerifier((config.evalSpec as { verifier: { text: string } }).verifier.text, {
      equality: true,
    });
    config.generator = {
      runner: 'shell-exec',
      command: { executable: '/bin/cp', args: ['{{input.baseline}}', '{{output.candidate}}'] },
    };
    config.routerThreshold = 1;
    save();
    const result = await machine<MutationResult>('run', path);
    expect(result.accepted).toBe(true);
    expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);
    const state = await inspect(result.runId);
    expect(state.run, JSON.stringify(state.waitingReasons)).toMatchObject({
      status: 'completed',
      runMode: 'debug',
    });
    expect(state.trajectory.loops[0]).toMatchObject({
      startedIterations: 1,
      stopReason: 'early_stop',
      incumbent: { iteration: 1 },
    });
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
}, 30000);

it('replays YAML runs with an explicit idempotency key and rejects changed payloads', () => {
  const fixture = setup('compiler-opt');
  try {
    const { config, path, save, ownerArgs } = fixture;
    config.generator = {
      runner: 'shell-exec',
      command: { executable: '/bin/cp', args: ['{{input.baseline}}', '{{output.candidate}}'] },
    };
    config.routerThreshold = 1;
    save();
    const args = ['run', path, '--idempotency-key', 'same-launch', ...ownerArgs, '--json'];
    const run = () => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
    const first = run();
    expect(first.status, first.stderr).toBe(0);
    const result = JSON.parse(first.stdout) as MutationResult;
    expect(result.accepted).toBe(true);
    expect(result.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const retry = run();
    expect(retry.status, retry.stderr).toBe(0);
    expect(JSON.parse(retry.stdout)).toStrictEqual(result);
    expect(parseCli([...args, '--run-id', 'explicit-run']).params.runId).toBe('explicit-run');

    config.routerThreshold = 2;
    save();
    const conflict = run();
    expect(conflict.status).toBe(1);
    expect(JSON.parse(conflict.stderr)).toMatchObject({
      code: -32010,
      data: { code: 'idempotency_conflict' },
    });
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
}, 30000);
