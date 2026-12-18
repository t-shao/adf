import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { RpcFault } from '@adf/protocol';
import {
  type AgentControlPaths,
  agentIsolationCapability,
  isolatedAgentCommand,
} from './isolation.js';
import type { AgentIsolationRequest } from './isolation-contract.js';
import { TrustedExecutables } from './trusted-executables.js';

export class TrustedCodexExecutables extends TrustedExecutables {
  constructor(configured: readonly string[] = []) {
    super('codex', 'Codex', configured);
  }
}

export function codexIsolationAvailable(): boolean {
  return agentIsolationCapability().available;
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

/** Agent-specific permissions, independent of the host's isolation implementation. */
export function codexIsolationPolicy(
  executable: string,
  args: readonly string[],
  workspace: string,
  control?: AgentControlPaths,
  probe = false,
): AgentIsolationRequest {
  const binDir = dirname(executable);
  const standalonePackagePattern =
    /[/\\]\.codex[/\\]packages[/\\]standalone[/\\]releases[/\\][^/\\]+[/\\]bin$/;
  const bundleRoot = standalonePackagePattern.test(binDir) ? dirname(binDir) : undefined;
  return {
    executable,
    args,
    workspace,
    additionalReadFiles: ['codex-exec-server', 'codex-code-mode-host'].map(name =>
      join(binDir, name),
    ),
    ...(bundleRoot ? { additionalReadRoots: [bundleRoot] } : {}),
    protectedPrefixes: probe ? [] : [join(control?.managedRoot ?? workspace, '.adf-supervisor')],
    ...(control ? { privateReadRoots: control.privateReadRoots, supervised: true } : {}),
    ...(probe ? { denyNetwork: true } : {}),
  };
}

/** Host-only boundary; the Codex CLI's own sandbox alone does not restrict host reads. */
export function isolatedCodexCommand(
  executable: string,
  args: readonly string[],
  workspace: string,
  control?: AgentControlPaths,
  probe = false,
) {
  return isolatedAgentCommand(codexIsolationPolicy(executable, args, workspace, control, probe));
}

export function probeCodex(executable: string, debug: boolean): Readonly<Record<string, string>> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'adf-codex-probe-')));
  try {
    const command = debug
      ? isolatedCodexCommand(executable, ['--version'], workspace, undefined, true)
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
