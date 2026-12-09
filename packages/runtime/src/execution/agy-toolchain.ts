import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { RpcFault } from '@adf/protocol';
import { openedPath } from '../storage/paths.js';
import { codexIsolationAvailable } from './codex-toolchain.js';
import { TrustedExecutables } from './trusted-executables.js';

export const AGY_RESULT = '.adf-agy-result.json';
export const AGY_SETTINGS = '.adf-agy-settings.json';
export const AGY_SCHEMA = '.adf-agy-schema.json';
export const AGY_HOME = '.adf-agy-home';
export const AGY_RESULT_LIMIT = 4 * 1024 * 1024;

export class TrustedAgyExecutables extends TrustedExecutables {
  constructor(configured: readonly string[] = []) {
    super('agy', 'AGY', configured);
  }
}

const systemReadRoots = [
  '/System/Library',
  '/System/Cryptexes/OS',
  '/System/Volumes/Preboot/Cryptexes/OS',
  '/usr',
  '/bin',
  '/sbin',
  '/Library/Apple',
  '/Library/Preferences',
  '/Library/Keychains',
  '/Library/Security',
  '/opt/homebrew',
  '/private/etc',
  '/dev',
  '/private/var/db',
  '/private/var/run',
];

export function isolatedAgyCommand(
  executable: string,
  args: readonly string[],
  workspace: string,
  allowedReadRoots: readonly string[] = [],
  probe = false,
) {
  if (!codexIsolationAvailable()) {
    throw new RpcFault('debug_isolation_refused', 'AGY requires supported OS isolation');
  }
  const roots = [...systemReadRoots, ...allowedReadRoots, workspace];
  const profile = [
    '(version 1)(allow default)(deny file-read*)(deny file-write*)',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") (literal ${JSON.stringify(executable)}) ${roots.map(root => `(subpath ${JSON.stringify(root)})`).join(' ')})`,
    `(allow file-write* (subpath ${JSON.stringify(workspace)}) (literal "/dev/null"))`,
    ...['.adf-supervisor', AGY_RESULT].map(
      name => `(deny file-read* file-write* (prefix ${JSON.stringify(join(workspace, name))}))`,
    ),
    ...[AGY_SETTINGS, AGY_SCHEMA].map(
      name => `(deny file-write* (literal ${JSON.stringify(join(workspace, name))}))`,
    ),
    ...(probe ? ['(deny network*)'] : []),
  ].join('');
  return { executable: '/usr/bin/sandbox-exec', args: ['-p', profile, executable, ...args] };
}

/** Only explicitly exported credential files are staged, never user settings or plugins. */
const credentialFiles = [
  'auth.json',
  'oauth_creds.json',
  '.gemini/oauth_creds.json',
  '.gemini/antigravity-cli/auth.json',
  '.gemini/antigravity-cli/oauth_creds.json',
];

export function readBoundedPrivateFile(path: string, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.nlink !== 1 || openedPath(fd) !== path || stats.size > limit) {
      throw new Error('Invalid private file');
    }
    const bytes = Buffer.alloc(stats.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) {
        break;
      }
      offset += count;
    }
    if (offset !== stats.size) {
      throw new Error('Private file changed during read');
    }
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function readCredentials(home: string): Readonly<Record<string, Buffer>> {
  if (!isAbsolute(home) || realpathSync(home) !== home || !statSync(home).isDirectory()) {
    throw new Error('Invalid AGY credential directory');
  }
  const files = Object.fromEntries(
    credentialFiles
      .filter(name => existsSync(join(home, name)))
      .map(name => [name, readBoundedPrivateFile(join(home, name), AGY_RESULT_LIMIT)]),
  );
  if (!Object.keys(files).length) {
    throw new Error('AGY credential files unavailable');
  }
  return files;
}

export function requireAgyDebugCredentials(credentials: Readonly<Record<string, string>>): void {
  try {
    if (
      !codexIsolationAvailable() ||
      !(credentials.AGY_HOME || credentials.GOOGLE_API_KEY || credentials.GEMINI_API_KEY)
    ) {
      throw new Error('Missing AGY isolation or credentials');
    }
    if (credentials.AGY_HOME) {
      readCredentials(credentials.AGY_HOME);
    }
  } catch {
    throw new RpcFault(
      'debug_isolation_refused',
      'AGY requires explicit debug credentials and OS isolation',
    );
  }
}

export function stageAgyHome(
  workspace: string,
  credentials: Readonly<Record<string, string>>,
  debug: boolean,
): Readonly<Record<string, string>> {
  const home = join(workspace, AGY_HOME);
  mkdirSync(home, { mode: 0o700 });
  if (debug) {
    requireAgyDebugCredentials(credentials);
    if (credentials.AGY_HOME) {
      for (const [name, bytes] of Object.entries(readCredentials(credentials.AGY_HOME))) {
        const path = join(home, name);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      }
    }
  }
  const { AGY_HOME: _sourceHome, ...secrets } = credentials;
  return { ...(debug ? secrets : {}), HOME: home, AGY_HOME: home, XDG_CONFIG_HOME: home };
}

export class AgyVersionProbe {
  private readonly cache = new Map<string, string>();

  probe(executable: string, debug: boolean): Readonly<Record<string, string>> {
    const stats = statSync(executable);
    const key = JSON.stringify([
      executable,
      debug,
      stats.dev,
      stats.ino,
      stats.size,
      stats.mtimeMs,
      stats.ctimeMs,
    ]);
    let version = this.cache.get(key);
    if (!version) {
      version = this.run(executable, debug);
      this.cache.set(key, version);
    }
    return { agyVersion: version, agyExecutable: executable };
  }

  private run(executable: string, debug: boolean): string {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'adf-agy-probe-')));
    try {
      const command = debug
        ? isolatedAgyCommand(executable, ['--version'], workspace, [], true)
        : { executable, args: ['--version'] };
      const version = execFileSync(command.executable, command.args, {
        cwd: workspace,
        env: {
          HOME: workspace,
          AGY_HOME: workspace,
          XDG_CONFIG_HOME: workspace,
          TMPDIR: workspace,
          PATH: '/usr/bin:/bin:/opt/homebrew/bin',
          LANG: 'C',
        },
        shell: false,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (!/^(?:agy(?:-cli)?\s+)?v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/i.test(version)) {
        throw new Error('Invalid AGY version response');
      }
      return version;
    } catch {
      throw new RpcFault(
        debug ? 'debug_isolation_refused' : 'validation_failed',
        'AGY version probe failed',
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }
}
