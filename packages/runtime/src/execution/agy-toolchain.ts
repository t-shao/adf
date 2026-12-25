import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { RpcFault } from '@adf/protocol';
import { readBoundedPrivateFile } from '../storage/paths.js';
import {
  type AgentControlPaths,
  agentIsolationCapability,
  isolatedAgentCommand,
} from './isolation.js';
import { TrustedExecutables } from './trusted-executables.js';

export const AGY_RESULT = '.adf-agy-result.json';
export const AGY_SETTINGS = '.adf-agy-settings.json';
export const AGY_SCHEMA = '.adf-agy-schema.json';
export const AGY_HOME = '.adf-agy-home';
export const AGY_RESULT_LIMIT = 4 * 1024 * 1024;

export class TrustedAgyExecutables extends TrustedExecutables {
  constructor(configured: readonly string[] = []) {
    super('agy', 'AGY', configured, true);
  }
}

export function isolatedAgyCommand(
  executable: string,
  args: readonly string[],
  workspace: string,
  options: {
    readRoots?: readonly string[];
    profileFiles?: readonly string[];
    probe?: boolean;
    control?: AgentControlPaths | undefined;
    temporaryLogin?: boolean;
  } = {},
) {
  const { readRoots = [], probe = false, control, temporaryLogin = false } = options;
  // The owner script has no supervisor files or sentinel. Headless registration
  // and status still use the full Linux mount and process restrictions.
  const ownerLogin =
    process.platform === 'linux' && !control && temporaryLogin && args[0] === 'login';
  if ((ownerLogin || options.profileFiles) && readRoots.length)
    throw new Error('Unexpected AGY read roots');
  return isolatedAgentCommand({
    executable,
    args,
    workspace,
    additionalReadRoots: readRoots,
    ...(options.profileFiles && { additionalReadFiles: options.profileFiles }),
    noChildProcesses: ownerLogin || !!options.profileFiles,
    temporaryLogin,
    protectedPrefixes:
      probe || ownerLogin
        ? []
        : ['.adf-supervisor', AGY_RESULT].map(name =>
            join(control?.managedRoot ?? workspace, name),
          ),
    ...(control ? { privateReadRoots: control.privateReadRoots, supervised: true } : {}),
    readOnlyFiles: [AGY_SETTINGS, AGY_SCHEMA].map(name => join(workspace, name)),
    denyNetwork: probe,
  });
}

export function isAgyProfileId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
  );
}

/** Only explicitly exported credential files are staged, never user settings or plugins. */
const credentialFiles = [
  'auth.json',
  'oauth_creds.json',
  '.gemini/oauth_creds.json',
  '.gemini/antigravity-cli/auth.json',
  '.gemini/antigravity-cli/oauth_creds.json',
];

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

/** Validate and read only explicitly selected AGY credential files; no process is launched. */
function validatedAgyCredentials(
  credentials: Readonly<Record<string, string>>,
): Readonly<Record<string, Buffer>> {
  try {
    if (credentials.AGY_AUTH === 'profile' || credentials.AGY_PROFILE !== undefined) {
      if (
        credentials.AGY_AUTH !== 'profile' ||
        !isAgyProfileId(credentials.AGY_PROFILE) ||
        Object.keys(credentials).length !== 2
      )
        throw new Error('Invalid AGY profile grant');
      return {};
    }
    if (credentials.AGY_AUTH === 'browser' && Object.keys(credentials).length === 1) return {};
    if (credentials.AGY_AUTH !== undefined) throw new Error('Invalid AGY authentication mode');
    if (!(credentials.AGY_HOME || credentials.GOOGLE_API_KEY || credentials.GEMINI_API_KEY)) {
      throw new Error('Missing AGY credentials');
    }
    return credentials.AGY_HOME ? readCredentials(credentials.AGY_HOME) : {};
  } catch {
    throw new RpcFault(
      'debug_isolation_refused',
      'AGY requires explicit debug credentials and OS isolation',
    );
  }
}

function requireAgyIsolation() {
  if (!agentIsolationCapability().available) {
    throw new RpcFault(
      'debug_isolation_refused',
      'AGY requires explicit debug credentials and OS isolation',
    );
  }
}

export function requireAgyDebugCredentials(credentials: Readonly<Record<string, string>>): void {
  requireAgyIsolation();
  validatedAgyCredentials(credentials);
}

/** Data-only home preparation. This does not provide or assert any isolation. */
export function prepareAgyHome(
  workspace: string,
  credentials: Readonly<Record<string, string>>,
  debug: boolean,
): Readonly<Record<string, string>> {
  const files = debug ? validatedAgyCredentials(credentials) : {};
  const home = join(workspace, AGY_HOME);
  mkdirSync(home, { mode: 0o700 });
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  }
  const { AGY_HOME: _sourceHome, AGY_AUTH: _mode, AGY_PROFILE: _profile, ...secrets } = credentials;
  return { ...(debug ? secrets : {}), HOME: home, AGY_HOME: home, XDG_CONFIG_HOME: home };
}

export function stageAgyHome(
  workspace: string,
  credentials: Readonly<Record<string, string>>,
  debug: boolean,
): Readonly<Record<string, string>> {
  // The production execution entry must always enforce the real OS boundary.
  if (debug) requireAgyIsolation();
  return prepareAgyHome(workspace, credentials, debug);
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
        ? isolatedAgyCommand(executable, ['--version'], workspace, { probe: true })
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
