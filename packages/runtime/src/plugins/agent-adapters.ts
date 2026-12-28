import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { CompiledEnvelope } from '@adf/kernel';
import type { ManagedProcessSpec, RunnerPlugin } from '@adf/plugin-sdk';
import {
  agyProfileDirectory,
  requireProfileGrant,
  supportsAgyProfile,
  useAgyProfile,
} from '../execution/agy-profile.js';
import {
  AGY_HOME,
  AGY_RESULT,
  AGY_RESULT_LIMIT,
  AgyVersionProbe,
  isolatedAgyCommand,
  requireAgyDebugCredentials,
  stageAgyHome,
  TrustedAgyExecutables,
} from '../execution/agy-toolchain.js';
import {
  isolatedCodexCommand,
  probeCodex,
  requireCodexDebugCredentials,
  TrustedCodexExecutables,
} from '../execution/codex-toolchain.js';
import { type AgentControlPaths, unisolatedSelection } from '../execution/isolation.js';
import type { SupervisorCommand } from '../execution/supervisor.js';
import type { Workspace } from '../execution/workspace.js';
import { stageLocalLogin } from '../local-codex.js';
import type { AgentMemory } from './agent-memory.js';
import { agyPlugin } from './agy.js';
import { codexPlugin, codexWithMemory } from './codex.js';

export interface ToolchainOptions {
  readonly executables?: readonly string[];
  readonly readRoots?: readonly string[];
}

type Credentials = Readonly<Record<string, string>>;
export type AdapterDebugCredentials = Readonly<Record<string, Credentials>>;
interface Launch {
  spec: ManagedProcessSpec;
  workspace: Workspace;
  envelope: CompiledEnvelope;
  debug: boolean;
  credentials: Credentials;
  control: AgentControlPaths | undefined;
}

// Trusted host hooks, never supplied by YAML, a graph, or a RunnerPlugin.
interface AgentAdapter {
  readonly plugin: RunnerPlugin;
  readonly withMemory?: (memory: AgentMemory) => RunnerPlugin;
  readonly scope: keyof AdapterDebugCredentials;
  readonly credentialNames: readonly string[];
  readonly home: string;
  readonly privatePath: (credentials: Credentials) => string | undefined;
  readonly validateCredentials: (credentials: Credentials) => void;
  readonly browserLogin?: (credentials: Credentials) => boolean;
  readonly loginProfile?: (credentials: Credentials) => string | undefined;
  readonly checkSession?: (executable: string, credentials: Credentials) => void;
  template(
    permissions: string,
    output: string,
  ): { sandbox: string | boolean; outputSpec: Readonly<Record<string, unknown>> };
  bind(options: ToolchainOptions): BoundToolchain;
}

export type AuthorizationStep = Pick<SupervisorCommand, 'executable' | 'args' | 'timeoutMs'>;

interface BoundToolchain {
  probe(executable: unknown, debug: boolean): Readonly<Record<string, string>>;
  prepare(request: Launch): Pick<SupervisorCommand, 'executable' | 'args' | 'env'> & {
    readonly authorization?: readonly AuthorizationStep[];
    readonly stageLogin?: () => void;
    readonly capture?:
      | { discardStdout: true; discardStderr: true }
      | {
          stdoutPath: string;
          stdoutByteLimit: number;
          discardStderr?: true;
          transcript?: 'antigravity-cli';
        }
      | { transientStdout: true; stdoutByteLimit: number };
  };
}

const codexHome = '.adf-codex-home';
const codex: AgentAdapter = {
  plugin: codexPlugin,
  withMemory: codexWithMemory,
  scope: 'codex',
  credentialNames: ['CODEX_HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'],
  home: codexHome,
  privatePath: ({ CODEX_HOME }) => (CODEX_HOME ? join(CODEX_HOME, 'auth.json') : undefined),
  validateCredentials: requireCodexDebugCredentials,
  template(permissions, output) {
    return {
      sandbox: permissions,
      outputSpec:
        permissions === 'workspace-write' ? { relativePath: output } : { fromLastMessage: true },
    };
  },
  bind({ executables, readRoots }) {
    if (readRoots?.length) throw new Error('Codex does not accept extra read roots');
    const trusted = new TrustedCodexExecutables(executables);
    return {
      probe: (executable, debug) => probeCodex(trusted.resolve(executable), debug),
      prepare({ spec, workspace, envelope, debug, credentials, control }) {
        const executable = trusted.resolve(spec.executable);
        const capture =
          (envelope.payload.config as { archiveSession?: unknown }).archiveSession === true
            ? { capture: { transientStdout: true as const, stdoutByteLimit: 256 * 1024 } }
            : {};
        if (!debug) return { executable, args: spec.args, env: {}, ...capture };
        requireCodexDebugCredentials(credentials);
        const { CODEX_HOME, ...secrets } = credentials;
        const home = join(workspace.path, codexHome);
        mkdirSync(home, { mode: 0o700 });
        const command = {
          ...isolatedCodexCommand(executable, spec.args, workspace.path, control),
          env: { ...secrets, CODEX_HOME: home },
        };
        const auth = join(home, 'auth.json');
        const local = unisolatedSelection()?.localCodex;
        if (local) {
          if (!CODEX_HOME) throw new Error('Missing local Codex login');
          return {
            ...command,
            stageLogin: () => stageLocalLogin(CODEX_HOME, auth, local.login),
            capture: { discardStdout: true, discardStderr: true },
          };
        }
        if (CODEX_HOME) {
          copyFileSync(join(CODEX_HOME, 'auth.json'), auth);
          chmodSync(auth, 0o600);
        }
        return { ...command, ...capture };
      },
    };
  },
};

const browserLogin = (credentials: Credentials) => credentials.AGY_AUTH === 'browser';
const loginProfile = (credentials: Credentials) =>
  credentials.AGY_AUTH === 'profile' ? credentials.AGY_PROFILE : undefined;

const agy: AgentAdapter = {
  plugin: agyPlugin,
  scope: 'agy',
  credentialNames: ['AGY_HOME', 'AGY_AUTH', 'AGY_PROFILE', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  home: AGY_HOME,
  privatePath: credentials => {
    const profile = loginProfile(credentials);
    return profile ? agyProfileDirectory(profile) : credentials.AGY_HOME;
  },
  validateCredentials: requireAgyDebugCredentials,
  browserLogin,
  loginProfile,
  checkSession(executable, credentials) {
    const profile = loginProfile(credentials);
    if (profile) requireProfileGrant(executable, profile);
  },
  template(permissions, output) {
    if (permissions !== 'workspace-write') throw new Error('agy supports workspace-write only');
    return { sandbox: true, outputSpec: { relativePath: output } };
  },
  bind({ executables, readRoots = [] }) {
    const trusted = new TrustedAgyExecutables(executables);
    const roots = readRoots.map(root => realpathSync(root)).sort();
    const version = new AgyVersionProbe();
    return {
      probe(executable, debug) {
        return {
          ...version.probe(trusted.resolve(executable), debug),
          agyReadRoots: JSON.stringify(roots),
        };
      },
      prepare({ spec, workspace, envelope, debug, credentials, control }) {
        const executable = trusted.resolve(spec.executable);
        const probe = version.probe(executable, debug);
        if (
          probe.agyVersion !== envelope.payload.agyVersion ||
          executable !== envelope.payload.executable
        )
          throw new Error('AGY toolchain changed after confirmation');
        const confirmed = envelope.toolPermissions?.agy as
          | {
              readRoots?: unknown;
              browserLogin?: unknown;
              loginProfile?: unknown;
              isolation?: unknown;
              transcript?: unknown;
            }
          | undefined;
        if (JSON.stringify(confirmed?.readRoots) !== JSON.stringify(roots))
          throw new Error('AGY read roots changed after confirmation');
        const login = browserLogin(credentials);
        const profile = loginProfile(credentials);
        if (
          login !== (confirmed?.browserLogin === true) ||
          profile !== confirmed?.loginProfile ||
          (profile && (!debug || !supportsAgyProfile(confirmed?.isolation) || roots.length)) ||
          (login && (!debug || confirmed?.isolation === 'none'))
        )
          throw new Error('AGY login requires an approved isolated attempt');
        const env = stageAgyHome(workspace.path, credentials, debug);
        const profileFiles = profile && useAgyProfile(executable, profile, workspace.path);
        const isolated = (args: readonly string[]) =>
          isolatedAgyCommand(executable, args, workspace.path, {
            readRoots: roots,
            control,
            temporaryLogin: login || !!profile,
            ...(profileFiles && { profileFiles }),
          });
        return {
          ...(debug ? isolated(spec.args) : { executable, args: spec.args }),
          ...((login || profile) && {
            authorization: [
              ...(login ? [{ ...isolated(['login']), timeoutMs: 300_000 }] : []),
              { ...isolated(['login', '--status']), timeoutMs: 15_000 },
            ],
          }),
          env,
          capture: {
            ...(confirmed?.transcript === 'antigravity-cli' && {
              transcript: 'antigravity-cli' as const,
            }),
            stdoutPath: join(workspace.managedPath ?? workspace.path, AGY_RESULT),
            stdoutByteLimit: AGY_RESULT_LIMIT,
            // Authentication failures can print interactive sign-in links on stderr.
            discardStderr: true,
          },
        };
      },
    };
  },
};

export const agentAdapters: readonly AgentAdapter[] = [codex, agy];

export function agentAdapter(runner: Pick<RunnerPlugin, 'id' | 'version'>) {
  const adapter = agentAdapters.find(
    ({ plugin }) => plugin.id === runner.id && plugin.version === runner.version,
  );
  if (!adapter && agentAdapters.some(({ plugin }) => plugin.id === runner.id)) {
    throw new Error(`Unsupported agent version: ${runner.id}@${runner.version}`);
  }
  return adapter;
}

export function agentPrivatePaths(credentials: AdapterDebugCredentials) {
  const paths: string[] = [];
  for (const adapter of agentAdapters) {
    const path = adapter.privatePath(credentials[adapter.scope] ?? {});
    if (path && existsSync(path)) paths.push(realpathSync(path));
  }
  return paths;
}

export function bindToolchains(options: Readonly<Record<string, ToolchainOptions>> = {}) {
  for (const id of Object.keys(options)) {
    if (!agentAdapters.some(adapter => adapter.plugin.id === id))
      throw new Error('Unknown agent toolchain');
  }
  const bindings = new Map(
    agentAdapters.map(adapter => [
      adapter,
      adapter.bind(
        Object.hasOwn(options, adapter.plugin.id) ? (options[adapter.plugin.id] ?? {}) : {},
      ),
    ]),
  );
  return (runner: Pick<RunnerPlugin, 'id' | 'version'>) => {
    const adapter = agentAdapter(runner);
    if (!adapter) return undefined;
    const binding = bindings.get(adapter);
    if (!binding) throw new Error('Missing agent toolchain');
    return { scope: adapter.scope, ...binding };
  };
}
