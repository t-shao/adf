import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcServer } from '@adf/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { compareRuns } from '../src/compare.js';
import { DriverService } from '../src/driver.js';
import {
  agentIsolationLimits,
  candidateIsolationBackend,
  candidateIsolationCapability,
  candidateIsolationLimits,
  candidateRunnerForDeployment,
  configureUnisolated,
  type IsolationCapability,
  isolatedAgentCommand,
  requireAgentIsolation,
  unisolatedSelection,
} from '../src/execution/isolation.js';
import {
  deploymentOf,
  loadHostPolicy,
  type UnisolatedDeployment,
  unisolatedHostFingerprint,
  unisolatedRiskTextVersion,
} from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { pinDeployment, recordedDeployment } from '../src/storage/owner-lock.js';

let directory: string;
let sequence = 0;
let driver: DriverService | undefined;

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'adf-unisolated-')));
});
afterEach(() => {
  driver?.close();
  driver = undefined;
  configureUnisolated(undefined);
  rmSync(directory, { recursive: true, force: true });
});

function writePolicy(extra: Record<string, unknown> = {}): string {
  const path = join(directory, 'policy.json');
  writeFileSync(path, JSON.stringify({ deployment: 'unisolated', trustedExecution: [], ...extra }));
  return path;
}

function consent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: ['agent', 'candidate'],
    operator: 'fixture-operator',
    riskTextVersion: unisolatedRiskTextVersion(),
    hostFingerprint: unisolatedHostFingerprint(),
    ...overrides,
  };
}

function writeConsent(value: Record<string, unknown>): void {
  writeFileSync(join(directory, 'consent.json'), JSON.stringify(value));
}

function loaded(extra: Record<string, unknown> = {}, accepted = consent()): UnisolatedDeployment {
  const path = writePolicy(extra);
  writeConsent(accepted);
  const policy = loadHostPolicy(path);
  expect(policy.unisolated).toBeDefined();
  return policy.unisolated!;
}

function selected(scope: readonly ('agent' | 'candidate')[]): void {
  configureUnisolated({
    operator: 'fixture-operator',
    riskTextVersion: unisolatedRiskTextVersion(),
    hostFingerprint: unisolatedHostFingerprint(),
    scope: [...scope],
  });
}

it('accepts a consent that names this host, this risk text and both capabilities', () => {
  const path = writePolicy();
  writeConsent({ ...consent(), acceptedAt: '2026-12-09T00:00:00Z' });
  const policy = loadHostPolicy(path);
  expect(deploymentOf(policy)).toBe('unisolated');
  expect(policy.unisolated).toStrictEqual({
    scope: ['agent', 'candidate'],
    operator: 'fixture-operator',
    riskTextVersion: unisolatedRiskTextVersion(),
    hostFingerprint: unisolatedHostFingerprint(),
    acceptedAt: '2026-12-09T00:00:00Z',
  });
  expect(policy.trustedOnly).toBeUndefined();
});

it('rejects an absent, stale or overreaching consent without enabling anything', () => {
  const cases: readonly (readonly [string, Record<string, unknown> | undefined])[] = [
    ['unreadable', undefined],
    ['unexpected or missing fields', { ...consent(), extra: true }],
    ['scope must list', consent({ scope: [] })],
    ['scope must be a subset', consent({ scope: ['agent', 'shell'] })],
    ['scope must be a subset', consent({ scope: ['root'] })],
    ['scope must not repeat', consent({ scope: ['agent', 'agent'] })],
    ['operator must be', consent({ operator: '   ' })],
    ['operator must be', consent({ operator: 'x'.repeat(201) })],
    ['riskTextVersion does not match', consent({ riskTextVersion: 'a'.repeat(64) })],
    ['hostFingerprint does not match', consent({ hostFingerprint: 'b'.repeat(64) })],
    ['acceptedAt must be', consent({ acceptedAt: 1 })],
  ];
  const path = writePolicy();
  for (const [message, value] of cases) {
    if (value === undefined) {
      rmSync(join(directory, 'consent.json'), { force: true });
    } else {
      writeConsent(value);
    }
    expect(() => loadHostPolicy(path)).toThrow(message);
  }
  expect(unisolatedSelection()).toBeUndefined();
});

it('runs Agent commands directly and states that no OS boundary exists', () => {
  selected(['agent']);
  expect(requireAgentIsolation()).toBe('none');
  const command = isolatedAgentCommand({
    executable: '/usr/bin/env',
    args: ['true'],
    workspace: directory,
    protectedPrefixes: [join(directory, 'private')],
  });
  expect(command).toStrictEqual({ executable: '/usr/bin/env', args: ['true'] });
  expect(agentIsolationLimits('none')).toStrictEqual(['no-os-isolation', 'no-filesystem-boundary']);
  expect(agentIsolationLimits('bubblewrap')).toStrictEqual([]);
});

it('keeps Agent and Candidate approval independent', () => {
  selected(['candidate']);
  const agent: IsolationCapability = {
    available: false,
    reason: 'Unisolated deployment does not approve Agent execution',
  };
  // No fallback to a sandbox probe: an unapproved scope is refused as written.
  expect(() => requireAgentIsolation()).toThrow(
    'Unisolated deployment does not approve Agent execution',
  );
  expect(agent.available).toBe(false);
  expect(candidateIsolationBackend()).toBe('none');
  expect(candidateIsolationLimits()).toStrictEqual(['no-os-isolation']);
  expect(candidateIsolationCapability(directory, false)).toStrictEqual({
    available: true,
    backend: 'none',
  });
  expect(candidateRunnerForDeployment().endsWith('candidate-passthrough')).toBe(true);

  configureUnisolated(undefined);
  expect(candidateIsolationLimits()).toStrictEqual([]);
  expect(candidateRunnerForDeployment().endsWith('candidate-runner')).toBe(true);
});

it('reports the owner-selected deployment through initialize', async () => {
  const unisolated = loaded();
  driver = new DriverService({ dataDir: join(directory, 'data'), unisolated });
  const server = new RpcServer(driver);
  const response = await server.dispatch({
    jsonrpc: '2.0',
    id: ++sequence,
    method: 'initialize',
    params: {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'fixture', version: '1', language: 'typescript' },
    },
  });
  expect((response as { result: { deployment?: string } }).result.deployment).toBe('unisolated');
  expect(unisolatedSelection()?.scope).toStrictEqual(['agent', 'candidate']);
});

it('[os-unisolated] runs the Candidate passthrough in the build directory with a scrubbed environment', () => {
  selected(['candidate']);
  const build = join(directory, 'build');
  mkdirSync(join(build, '.tmp'), { mode: 0o700, recursive: true });
  const runner = candidateRunnerForDeployment();
  expect(runner.endsWith('candidate-passthrough')).toBe(true);
  const run = (mode: string | undefined, script: string) =>
    spawnSync(runner, ['/bin/sh', '-c', script], {
      encoding: 'utf8',
      timeout: 10000,
      env: {
        PATH: '/usr/bin:/bin',
        ADF_CANDIDATE_BUILD_DIR: build,
        ...(mode === undefined ? {} : { ADF_CANDIDATE_MODE: mode }),
        ADF_FIXTURE_SECRET: 'must-not-be-inherited',
        HOME: '/',
      },
    });

  // No marker, wrong marker, and a build directory that does not exist are all refused.
  expect(run(undefined, 'true').status).toBe(125);
  expect(run('sandbox', 'true').status).toBe(125);
  expect(
    spawnSync(runner, ['/bin/sh', '-c', 'true'], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', ADF_CANDIDATE_BUILD_DIR: join(directory, 'absent') },
    }).status,
  ).toBe(125);

  const observed = run(
    'none',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder must reach the shell verbatim.
    'pwd; printf "path=%s\\n" "$PATH"; printf "secret=%s\\n" "${ADF_FIXTURE_SECRET:-unset}"',
  );
  expect(observed.status).toBe(0);
  const lines = observed.stdout.trim().split('\n');
  expect(lines[0]).toBe(build);
  expect(lines[1]).toBe('path=/usr/bin:/bin:/usr/sbin:/sbin');
  expect(lines[2]).toBe('secret=unset');

  // Candidate exit codes stay distinguishable from infrastructure failures.
  expect(run('none', 'exit 3').status).toBe(3);
  expect(run('none', 'exit 0').status).toBe(0);
  // A candidate killed by a signal is an ordinary candidate failure (64), never the
  // infrastructure status 125 that verifiers treat as "isolation unavailable".
  const signalled = spawnSync(runner, ['/bin/sh', '-c', 'kill -SEGV $$'], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      PATH: '/usr/bin:/bin',
      ADF_CANDIDATE_BUILD_DIR: build,
      ADF_CANDIDATE_MODE: 'none',
    },
  });
  expect(signalled.status).toBe(64);
});

it('pins one deployment per data directory and refuses a later change', () => {
  const dataDir = join(directory, 'data');
  const standard = new DriverService({ dataDir });
  standard.close();
  expect(recordedDeployment(dataDir)).toBe('standard');
  const unisolated = loaded();
  expect(() => new DriverService({ dataDir, unisolated })).toThrow(
    'Data directory was recorded as standard',
  );
  // The refused owner released the data directory for the next legitimate start.
  const again = new DriverService({ dataDir });
  again.close();
});

it('refuses to compare runs across isolation levels', () => {
  const dataDir = join(directory, 'compare-data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  pinDeployment(dataDir, 'unisolated');
  const blobs = new BlobStore(dataDir);
  const result = compareRuns(
    {} as never,
    blobs,
    () => {
      throw new Error('runs must not be read once isolation differs');
    },
    () => undefined,
    'standard',
  );
  expect(result).toStrictEqual({
    comparable: false,
    reasons: ['isolation_mismatch'],
    controlEvidence: { isolation: { deployment: 'standard', recorded: 'unisolated' } },
  });
});
