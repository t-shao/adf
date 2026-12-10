import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcFault } from '@adf/protocol';
import { linuxAgentCapability, linuxAgentCommand } from './linux-agent-isolation.js';

export type IsolationCapability<
  Backend extends string = 'seatbelt' | 'bubblewrap' | 'bubblewrap-landlock' | 'none',
> =
  | { readonly available: true; readonly backend: Backend }
  | { readonly available: false; readonly reason: string };

export const candidateRunner = fileURLToPath(
  new URL('../../dist/candidate-runner', import.meta.url),
);

/** Unisolated Candidate entry point; enforces only the kernel-independent guarantees. */
export const candidatePassthrough = fileURLToPath(
  new URL('../../dist/candidate-passthrough', import.meta.url),
);

export type AgentBackend = 'seatbelt' | 'bubblewrap' | 'none';

/** Capabilities an owner may approve for the unisolated deployment. */
export type UnisolatedScope = 'agent' | 'candidate';

/** Owner-signed consent for execution without OS isolation. */
export interface UnisolatedSelection {
  readonly operator: string;
  readonly riskTextVersion: string;
  readonly hostFingerprint: string;
  readonly scope: readonly UnisolatedScope[];
}

let unisolated: UnisolatedSelection | undefined;

/**
 * The only way to reach the unisolated deployment. It is never a fallback for a
 * failed probe: the Runtime calls it with a validated consent record, and every
 * envelope, report and HTTP response is stamped with the resulting limits.
 */
export function configureUnisolated(selection: UnisolatedSelection | undefined): void {
  unisolated =
    selection === undefined
      ? undefined
      : Object.freeze({ ...selection, scope: [...selection.scope] });
}

export function unisolatedSelection(): UnisolatedSelection | undefined {
  return unisolated;
}

function unisolatedAllows(scope: UnisolatedScope): boolean {
  return unisolated?.scope.includes(scope) ?? false;
}

export function agentIsolationCapability(): IsolationCapability<AgentBackend> {
  if (unisolated !== undefined) {
    return unisolatedAllows('agent')
      ? { available: true, backend: 'none' }
      : { available: false, reason: 'Unisolated deployment does not approve Agent execution' };
  }
  if (process.platform === 'linux') return linuxAgentCapability();
  if (process.platform !== 'darwin') {
    return { available: false, reason: 'No verified Agent isolation backend for this platform' };
  }
  const probe = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', '(version 1)(allow default)(deny file-write*)', '/usr/bin/true'],
    { timeout: 5000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', LANG: 'C' } },
  );
  return probe.status === 0
    ? { available: true, backend: 'seatbelt' }
    : { available: false, reason: 'Seatbelt capability probe failed' };
}

export function requireAgentIsolation(): AgentBackend {
  const capability = agentIsolationCapability();
  if (!capability.available) {
    throw new RpcFault('debug_isolation_refused', capability.reason);
  }
  return capability.backend;
}

/** Machine-readable statement of what a backend does not provide. */
export function agentIsolationLimits(backend: AgentBackend): readonly string[] {
  return backend === 'none' ? ['no-os-isolation', 'no-filesystem-boundary'] : [];
}

/**
 * Platform-neutral Agent filesystem contract. Only the backend knows how a
 * system read root, writable workspace, or protected prefix is represented.
 */
export interface AgentIsolationRequest {
  readonly executable: string;
  readonly args: readonly string[];
  readonly workspace: string;
  readonly additionalReadRoots?: readonly string[];
  readonly additionalReadFiles?: readonly string[];
  readonly protectedPrefixes: readonly string[];
  readonly readOnlyFiles?: readonly string[];
  readonly denyNetwork?: boolean;
  /** Host-only managed roots must never be mounted as Agent read roots. */
  readonly privateReadRoots?: readonly string[];
  /** The supervisor supplies a lifetime sentinel descriptor only for actual execution. */
  readonly supervised?: boolean;
}

/** Host-only inputs supplied by ExternalExecution, not the workflow. */
export interface AgentControlPaths {
  readonly managedRoot: string;
  readonly privateReadRoots: readonly string[];
}

const seatbeltSystemReadRoots = [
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

/** Pure serialization, independently testable; it is not evidence of OS enforcement. */
export function seatbeltProfile(request: AgentIsolationRequest): string {
  const roots = [
    ...seatbeltSystemReadRoots,
    request.workspace,
    ...(request.additionalReadRoots ?? []),
  ];
  const readFiles = [request.executable, ...(request.additionalReadFiles ?? [])];
  const literal = (path: string) => `(literal ${JSON.stringify(path)})`;
  const subtree = (path: string) => `(subpath ${JSON.stringify(path)})`;
  return [
    '(version 1)(allow default)(deny file-read*)(deny file-write*)',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") ${roots.map(subtree).join(' ')} ${readFiles.map(literal).join(' ')})`,
    `(allow file-write* ${subtree(request.workspace)} (literal "/dev/null"))`,
    ...request.protectedPrefixes.map(
      path => `(deny file-read* file-write* (prefix ${JSON.stringify(path)}))`,
    ),
    ...(request.readOnlyFiles ?? []).map(path => `(deny file-write* ${literal(path)})`),
    ...(request.denyNetwork ? ['(deny network*)'] : []),
  ].join('');
}

/** Select only an available real backend. There is no no-op implementation. */
export function isolatedAgentCommand(request: AgentIsolationRequest): {
  executable: string;
  args: readonly string[];
} {
  const backend = requireAgentIsolation();
  switch (backend) {
    case 'none':
      // Owner-signed unisolated deployment: no wrapper, so the Agent runs with the
      // Driver OS user and can reach every path that user can.
      return { executable: request.executable, args: request.args };
    case 'bubblewrap':
      return linuxAgentCommand(request);
    case 'seatbelt':
      return {
        executable: '/usr/bin/sandbox-exec',
        args: ['-p', seatbeltProfile(request), request.executable, ...request.args],
      };
  }
}

/** Planned contract, not a capability claim. The real probe must succeed before execution. */
export function candidateIsolationContract(): 'seatbelt' | 'bubblewrap-landlock' {
  if (process.platform === 'darwin') return 'seatbelt';
  if (process.platform === 'linux') return 'bubblewrap-landlock';
  throw new Error('Unsupported Candidate isolation platform');
}

/** Backend frozen into the envelope; `none` only with an owner-signed consent. */
export function candidateIsolationBackend(): 'seatbelt' | 'bubblewrap-landlock' | 'none' {
  return unisolatedAllows('candidate') ? 'none' : candidateIsolationContract();
}

export function candidateIsolationLimits(): readonly string[] {
  return unisolatedAllows('candidate') ? ['no-os-isolation'] : [];
}

/** The trusted verifier launches candidates through this entry point. */
export function candidateRunnerForDeployment(): string {
  return unisolatedAllows('candidate') ? candidatePassthrough : candidateRunner;
}

/** Probe the real candidate boundary before starting the trusted verifier. */
export function candidateIsolationCapability(
  build: string,
  strictRead: boolean,
): IsolationCapability {
  if (unisolatedAllows('candidate')) {
    // No kernel boundary to probe; the passthrough entry still validates the build
    // directory and environment before the first candidate command.
    return { available: true, backend: 'none' };
  }
  if (unisolated !== undefined) {
    return {
      available: false,
      reason: 'Unisolated deployment does not approve Candidate execution',
    };
  }
  const probe = spawnSync(candidateRunner, ['/usr/bin/true'], {
    env: {
      ADF_CANDIDATE_BUILD_DIR: build,
      ...(strictRead ? { ADF_CANDIDATE_STRICT_READ: '1' } : {}),
    },
    timeout: 5000,
    encoding: 'utf8',
    maxBuffer: 4096,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (probe.status === 0 && (process.platform === 'darwin' || process.platform === 'linux')) {
    return {
      available: true,
      backend: candidateIsolationContract(),
    };
  }
  return {
    available: false,
    reason: probe.stderr?.trim() || probe.error?.message || 'Candidate isolation probe failed',
  };
}

/** Local diagnostics only; a successful capability probe is not a security test. */
export function inspectIsolationCapabilities() {
  const build = realpathSync(mkdtempSync(join(tmpdir(), 'adf-isolation-probe-')));
  try {
    mkdirSync(join(build, '.tmp'), { mode: 0o700 });
    return {
      agent: agentIsolationCapability(),
      candidate: candidateIsolationCapability(build, true),
      unisolated: {
        selected: unisolated !== undefined,
        scope: unisolated?.scope ?? [],
      },
    };
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
}
