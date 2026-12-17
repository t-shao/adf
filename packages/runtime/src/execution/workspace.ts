import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { RpcFault } from '@adf/protocol';
import { within } from '../storage/paths.js';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface Workspace {
  readonly path: string;
  /** Host-only control root, never mounted in the Linux Agent namespace. */
  readonly managedPath?: string;
  readonly env: Readonly<Record<string, string>>;
}

export function workspacePath(dataDir: string, runId: string, attemptSeq: number): string {
  if (!Number.isSafeInteger(attemptSeq) || attemptSeq < 1) {
    throw new RpcFault('invalid_params', 'Invalid attempt sequence');
  }
  return join(dataDir, 'workspaces', sha256(runId).slice(0, 16), String(attemptSeq));
}

export function agentWorkPath(root: string): string {
  return join(root, '.adf-agent-work');
}

export function createWorkspace(
  dataDir: string,
  runId: string,
  attemptSeq: number,
  separateControl = false,
): Workspace {
  const root = workspacePath(dataDir, runId, attemptSeq);
  const parent = join(root, '..');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (realpathSync(parent) !== parent || !within(dataDir, parent)) {
    throw new RpcFault('path_access_denied');
  }
  mkdirSync(root, { mode: 0o700 });
  const path = separateControl ? agentWorkPath(root) : root;
  if (separateControl) mkdirSync(path, { mode: 0o700 });
  const home = join(path, '.adf-home');
  const config = join(path, '.adf-config');
  const tmp = join(path, '.adf-tmp');
  for (const directory of [home, config, tmp]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  return {
    path,
    ...(separateControl ? { managedPath: root } : {}),
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
      LANG: 'C',
      HOME: home,
      XDG_CONFIG_HOME: config,
      TMPDIR: tmp,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  };
}

export function requireDebugIsolation(runMode: 'production' | 'debug', trusted: boolean): void {
  // An independent directory and sanitized environment are not an OS sandbox.
  if (runMode === 'debug' && !trusted) {
    throw new RpcFault('debug_isolation_refused');
  }
}
