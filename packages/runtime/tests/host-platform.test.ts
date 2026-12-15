import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hostCompiler, hostToolVersion, resolveHostTool } from '../src/execution/host-tools.js';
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

it('validates a compiler symlink target while preserving its invocation name', () => {
  const target = join(directory, 'clang');
  const alias = join(directory, 'clang++');
  writeFileSync(target, '#!/bin/sh\nprintf "%s 1.2.3\\n" "$0"\n', { mode: 0o700 });
  symlinkSync(target, alias);
  vi.stubEnv('PATH', directory);
  vi.stubEnv('ADF_TEST_CXX', 'clang++');
  expect(resolveHostTool('clang++')).toBe(target);
  expect(hostCompiler()).toBe(alias);
  expect(hostToolVersion(hostCompiler())).toBe(`${alias} 1.2.3`);
  chmodSync(target, 0o600);
  expect(() => hostCompiler()).toThrow('Host tool unavailable');
});

it('keeps host credentials and unrelated variables out of tool version probes', () => {
  const executable = join(directory, 'version-fixture');
  writeFileSync(
    executable,
    `#!/bin/sh
set -eu
test "$1" = --version
test "$PATH" = /usr/bin:/bin
test -z "\${ADF_CODEX_API_KEY+x}\${GEPA_REFLECTION_API_KEY+x}\${OPENAI_API_KEY+x}"
test -z "\${CODEX_HOME+x}\${AGY_HOME+x}\${CUSTOM_TOKEN+x}\${UNRELATED_HOST_VALUE+x}"
printf 'fixture 1.2.3\\n'
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', '/usr/bin:/bin');
  for (const name of [
    'ADF_CODEX_API_KEY',
    'GEPA_REFLECTION_API_KEY',
    'OPENAI_API_KEY',
    'CODEX_HOME',
    'AGY_HOME',
    'CUSTOM_TOKEN',
    'UNRELATED_HOST_VALUE',
  ]) {
    vi.stubEnv(name, 'synthetic-host-value');
  }
  expect(hostToolVersion(executable)).toBe('fixture 1.2.3');
});

it('links a trusted static C++ fixture with the configured host compiler driver', () => {
  const source = join(directory, 'static.cpp');
  const executable = join(directory, 'static');
  // This is an owner-controlled test fixture; never execute candidate code here.
  writeFileSync(
    source,
    '#include <iostream>\n#include <vector>\nint main() { std::vector<int> v{1, 2}; std::cout << v.size(); }\n',
  );
  execFileSync(hostCompiler(), ['-O2', '-std=c++17', source, '-o', executable], {
    timeout: 15_000,
  });
  expect(existsSync(executable)).toBe(true);
}, 20_000);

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
