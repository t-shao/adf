import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hostToolVersion, resolveHostTool } from '../src/execution/host-tools.js';
import {
  agentIsolationCapability,
  candidateIsolationCapability,
  inspectIsolationCapabilities,
  requireAgentIsolation,
} from '../src/execution/isolation.js';
import { linuxAgentArguments } from '../src/execution/linux-agent-isolation.js';

let directory: string;
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'adf-platform-')));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it('resolves only executable regular files from owner-configured absolute paths', () => {
  const executable = join(directory, 'fixture compiler');
  writeFileSync(executable, '#!/bin/sh\nprintf "fixture 1.2.3\\n"\n', { mode: 0o700 });
  vi.stubEnv('PATH', `relative:${directory}`);
  expect(resolveHostTool('fixture compiler')).toBe(executable);
  expect(resolveHostTool(executable)).toBe(executable);
  expect(hostToolVersion(executable)).toBe('fixture 1.2.3');
  expect(() => resolveHostTool('./fixture compiler')).toThrow('Host tool unavailable');
  expect(() => resolveHostTool(directory)).toThrow('Host tool unavailable');
  chmodSync(executable, 0o600);
  expect(() => resolveHostTool(executable)).toThrow('Host tool unavailable');
});

it('reports actual capabilities without treating an unavailable backend as usable', () => {
  const capabilities = inspectIsolationCapabilities();
  expect(capabilities.agent).toEqual(agentIsolationCapability());
  if (capabilities.agent.available) {
    expect(requireAgentIsolation()).toBe(capabilities.agent.backend);
  } else {
    expect(capabilities.agent.reason).not.toBe('');
    expect(() => requireAgentIsolation()).toThrow();
  }
  if (capabilities.candidate.available) {
    expect(['seatbelt', 'bubblewrap-landlock']).toContain(capabilities.candidate.backend);
  } else {
    expect(capabilities.candidate.reason).not.toBe('');
  }
});

it('rejects a preflight with a missing candidate build directory', () => {
  mkdirSync(join(directory, 'existing'));
  const result = candidateIsolationCapability(join(directory, 'missing'), true);
  expect(result).toMatchObject({ available: false });
  if (!result.available) expect(result.reason).toContain('Cannot resolve build directory');
});

it('constructs a Linux Agent mount view without mounting managed state or host root', () => {
  const work = join(directory, 'work');
  const control = join(directory, 'control');
  const asset = join(directory, 'assets');
  mkdirSync(work);
  mkdirSync(control);
  mkdirSync(asset);
  const executable = join(directory, 'agent');
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const settings = join(work, 'settings');
  writeFileSync(settings, '{}');
  const request = {
    executable,
    args: ['--version'],
    workspace: work,
    protectedPrefixes: [join(control, '.adf-supervisor')],
    privateReadRoots: [control],
    additionalReadRoots: [asset],
    readOnlyFiles: [settings],
    supervised: true,
    denyNetwork: true,
  };
  const args = linuxAgentArguments(request);
  expect(args).toEqual(
    expect.arrayContaining([
      '--unshare-user',
      '--disable-userns',
      '--unshare-pid',
      '--unshare-net',
      '--unshare-ipc',
      '--cap-drop',
      '--die-with-parent',
      '--sync-fd',
    ]),
  );
  const mounts = args.flatMap((argument, index) =>
    ['--ro-bind', '--bind'].includes(argument) ? [args.slice(index, index + 3)] : [],
  );
  expect(mounts).toContainEqual(['--bind', work, work]);
  expect(mounts).toContainEqual(['--ro-bind', executable, executable]);
  expect(mounts).toContainEqual(['--ro-bind', asset, asset]);
  expect(mounts).toContainEqual(['--ro-bind', settings, settings]);
  expect(mounts.filter(mount => mount[0] === '--bind')).toEqual([['--bind', work, work]]);
  expect(
    mounts.some(mount => mount[1] === '/' || mount[1] === control || mount[1] === directory),
  ).toBe(false);
  expect(() => linuxAgentArguments({ ...request, additionalReadRoots: [directory] })).toThrow(
    'Unsafe Linux Agent read root',
  );
  expect(() =>
    linuxAgentArguments({ ...request, protectedPrefixes: [join(work, 'proof')] }),
  ).toThrow('managed files must be outside');
});
