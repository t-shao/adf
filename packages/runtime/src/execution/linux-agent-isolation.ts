import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentIsolationRequest, IsolationCapability } from './isolation-contract.js';

const bubblewrap = '/usr/bin/bwrap';

// No host /, /home, /tmp, /run, /sys, or host /proc mounts. Only the
// administrator's system toolchain and the minimal loader/DNS/CA inputs.
const systemRoots = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/lib32',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/hosts',
  '/etc/resolv.conf',
  '/etc/ssl/certs',
  '/etc/ca-certificates.conf',
  '/etc/localtime',
];

function within(root: string, path: string): boolean {
  const difference = relative(root, path);
  return (
    difference === '' ||
    (!isAbsolute(difference) && difference !== '..' && !difference.startsWith('../'))
  );
}

function overlaps(left: string, right: string): boolean {
  return within(left, right) || within(right, left);
}

function canonical(path: string): string {
  if (!isAbsolute(path) || realpathSync(path) !== path) {
    throw new Error('Isolation requires a canonical absolute path');
  }
  return path;
}

function trustedBubblewrap(): string {
  const stats = lstatSync(bubblewrap);
  if (
    process.getuid?.() === 0 ||
    realpathSync(bubblewrap) !== bubblewrap ||
    !stats.isFile() ||
    stats.uid !== 0 ||
    (stats.mode & 0o6022) !== 0
  ) {
    throw new Error(
      'Linux isolation requires a non-root owner and root-owned non-setuid /usr/bin/bwrap',
    );
  }
  accessSync(bubblewrap, constants.X_OK);
  return bubblewrap;
}

/**
 * Construct a closed mount view; a lexical prefix deny cannot be expressed
 * by a writable bind mount. The Runtime must place real managed files outside
 * the mounted work directory. This function validates that separation before
 * generating any command.
 */
export function linuxAgentArguments(request: AgentIsolationRequest): readonly string[] {
  const workspace = canonical(request.workspace);
  if (
    !statSync(workspace).isDirectory() ||
    systemRoots.some(root => overlaps(root, workspace)) ||
    ['/tmp', '/home', '/root', '/var', '/etc'].some(root => within(workspace, root)) ||
    ['/proc', '/dev', '/sys', '/run', '/etc'].some(root => within(root, workspace))
  ) {
    throw new Error('Invalid Linux Agent writable workspace');
  }
  const privateRoots = (request.privateReadRoots ?? []).map(canonical);
  for (const prefix of request.protectedPrefixes) {
    if (!isAbsolute(prefix) || within(workspace, prefix)) {
      throw new Error('Linux Agent managed files must be outside the writable workspace');
    }
  }
  const protectedRoots = [...privateRoots, ...request.protectedPrefixes];
  for (const root of protectedRoots) {
    if (systemRoots.some(systemRoot => overlaps(systemRoot, root))) {
      throw new Error('Managed state or credentials overlap a Linux system read root');
    }
  }

  const args = [
    '--unshare-user',
    '--disable-userns',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--new-session',
    ...(request.denyNetwork ? ['--unshare-net'] : []),
    ...(request.supervised ? ['--sync-fd', '3'] : []),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--dir',
    '/tmp',
  ];
  for (const root of systemRoots) {
    if (existsSync(root)) args.push('--ro-bind', root, root);
  }
  for (const root of request.additionalReadRoots ?? []) {
    const path = canonical(root);
    if (
      !statSync(path).isDirectory() ||
      overlaps(workspace, path) ||
      ['/tmp', '/home', '/root', '/var', '/etc', homedir()].some(root => within(path, root)) ||
      protectedRoots.some(protectedRoot => overlaps(protectedRoot, path)) ||
      ['/proc', '/sys', '/dev', '/run'].some(systemRoot => overlaps(systemRoot, path))
    ) {
      throw new Error('Unsafe Linux Agent read root overlaps managed or special state');
    }
    if (!systemRoots.some(systemRoot => within(systemRoot, path))) {
      args.push('--ro-bind', path, path);
    }
  }
  // Only the reusable login needs this entry. It applies the process policy
  // before executing the CLI inside this same mount namespace.
  const entry = request.noChildProcesses
    ? [fileURLToPath(new URL('../../dist/agent-no-children', import.meta.url)), request.executable]
    : [request.executable];
  const files = [...entry, ...(request.additionalReadFiles ?? [])];
  for (const [index, file] of files.entries()) {
    // Only ordinary adapter helpers may be optional.
    if (!request.noChildProcesses && index > 0 && !lstatSync(file, { throwIfNoEntry: false }))
      continue;
    const path = canonical(file);
    if (
      !statSync(path).isFile() ||
      within(workspace, path) ||
      request.protectedPrefixes.some(prefix => path.startsWith(prefix)) ||
      ['/proc', '/sys', '/dev', '/run'].some(root => within(root, path))
    ) {
      throw new Error('Unsafe Linux Agent executable or helper');
    }
    if (!systemRoots.some(root => within(root, path))) {
      args.push('--ro-bind', path, path);
    }
  }
  args.push('--bind', workspace, workspace);
  for (const file of request.readOnlyFiles ?? []) {
    if (!isAbsolute(file) || !within(workspace, file) || file === workspace) {
      throw new Error('Invalid Linux Agent protected input');
    }
    // Optional schema may not exist; it is not a managed input in that case.
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    const path = canonical(file);
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Unsafe protected Agent input');
    args.push('--ro-bind', path, path);
  }
  args.push('--remount-ro', '/', '--chdir', workspace, '--', ...entry, ...request.args);
  return args;
}

export function linuxAgentCommand(request: AgentIsolationRequest) {
  return { executable: trustedBubblewrap(), args: linuxAgentArguments(request) };
}

/** Real, harmless capability check: positive workspace write and protected sibling/input denial. */
export function linuxAgentCapability(): IsolationCapability<'bubblewrap'> {
  let root: string | undefined;
  try {
    trustedBubblewrap();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-linux-agent-probe-')));
    const work = join(root, 'work');
    mkdirSync(work, { mode: 0o700 });
    const secret = join(root, 'private');
    const input = join(work, 'read-only');
    writeFileSync(secret, 'private', { mode: 0o600 });
    writeFileSync(input, 'input', { mode: 0o600 });
    const command = linuxAgentCommand({
      executable: realpathSync('/bin/sh'),
      args: [
        '-c',
        'test "$(cat "$1")" = input && printf ok > allowed && ! test -e "$2" && ! (printf changed > "$1")',
        'probe',
        input,
        secret,
      ],
      workspace: work,
      protectedPrefixes: [secret],
      privateReadRoots: [root],
      readOnlyFiles: [input],
      denyNetwork: true,
    });
    const probe = spawnSync(command.executable, command.args, {
      timeout: 5000,
      encoding: 'utf8',
      maxBuffer: 4096,
      env: { PATH: '/usr/bin:/bin', LANG: 'C', HOME: work, TMPDIR: work },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (
      probe.status !== 0 ||
      readFileSync(join(work, 'allowed'), 'utf8') !== 'ok' ||
      readFileSync(input, 'utf8') !== 'input' ||
      readFileSync(secret, 'utf8') !== 'private'
    ) {
      return {
        available: false,
        reason:
          probe.stderr?.trim() || probe.error?.message || 'Linux Agent isolation probe failed',
      };
    }
    return { available: true, backend: 'bubblewrap' };
  } catch (error) {
    return { available: false, reason: String(error) };
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}
