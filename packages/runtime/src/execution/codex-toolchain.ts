import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { RpcFault } from '@adf/protocol';
import { TrustedExecutables } from './trusted-executables.js';

export class TrustedCodexExecutables extends TrustedExecutables {
  constructor(configured: readonly string[] = [], allowSystem = true) {
    super('codex', 'Codex', configured, allowSystem);
  }
}

const quote = (path: string) => JSON.stringify(path);

export function codexIsolationAvailable(): boolean {
  return process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
}

export function requireCodexDebugCredentials(credentials: Readonly<Record<string, string>>): void {
  if (!codexIsolationAvailable() || !(credentials.CODEX_HOME || credentials.OPENAI_API_KEY)) {
    throw new RpcFault(
      'debug_isolation_refused',
      'Codex requires explicit debug credentials and OS isolation',
    );
  }
  if (credentials.CODEX_HOME) {
    try {
      if (
        !isAbsolute(credentials.CODEX_HOME) ||
        !statSync(join(credentials.CODEX_HOME, 'auth.json')).isFile()
      ) {
        throw new Error('Invalid debug credential file');
      }
    } catch {
      throw new RpcFault(
        'debug_isolation_refused',
        'Explicit Codex debug credential file unavailable',
      );
    }
  }
}

/** Host-only boundary; the Codex CLI's own sandbox alone does not restrict host reads. */
export function isolatedCodexCommand(
  executable: string,
  args: readonly string[],
  workspace: string,
) {
  if (!codexIsolationAvailable()) {
    throw new RpcFault(
      'debug_isolation_refused',
      'Codex requires a supported OS isolation boundary',
    );
  }
  const readRoots = [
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
    workspace,
  ];
  const binDir = dirname(executable);
  const standalonePackagePattern =
    /[/\\]\.codex[/\\]packages[/\\]standalone[/\\]releases[/\\][^/\\]+[/\\]bin$/;
  const bundleRoot = standalonePackagePattern.test(binDir) ? dirname(binDir) : undefined;
  const helperPaths = ['codex-exec-server', 'codex-code-mode-host'].map(name => join(binDir, name));
  const executableReads = [
    ...[executable, ...helperPaths].map(path => `(literal ${quote(path)})`),
    ...(bundleRoot ? [`(subpath ${quote(bundleRoot)})`] : []),
  ].join(' ');
  const profile = [
    '(version 1)(allow default)(deny file-read*)(deny file-write*)',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") ${readRoots.map(path => `(subpath ${quote(path)})`).join(' ')} ${executableReads})`,
    `(allow file-write* (subpath ${quote(workspace)}) (literal "/dev/null"))`,
    `(deny file-read* file-write* (prefix ${quote(join(workspace, '.adf-supervisor'))}))`,
  ].join('');
  return { executable: '/usr/bin/sandbox-exec', args: ['-p', profile, executable, ...args] };
}

export function probeCodex(executable: string, debug: boolean): Readonly<Record<string, string>> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'adf-codex-probe-')));
  try {
    const command = debug
      ? isolatedCodexCommand(executable, ['--version'], workspace)
      : { executable, args: ['--version'] };
    const version = execFileSync(command.executable, command.args, {
      cwd: workspace,
      env: {
        HOME: workspace,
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
    if (!version || !/^codex(?:-cli)?\s+[^\r\n]+$/.test(version)) {
      throw new Error('Invalid Codex version response');
    }
    return { codexVersion: version, codexExecutable: executable };
  } catch (error) {
    if (debug) {
      throw new RpcFault(
        'debug_isolation_refused',
        'Codex version probe failed inside OS isolation',
      );
    }
    throw error;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
