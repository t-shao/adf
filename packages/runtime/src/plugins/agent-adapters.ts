import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { CompiledEnvelope } from '@adf/kernel';
import type { ManagedProcessSpec, RunnerPlugin } from '@adf/plugin-sdk';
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
import type { AgentControlPaths } from '../execution/isolation.js';
import type { SupervisorCommand } from '../execution/supervisor.js';
import type { Workspace } from '../execution/workspace.js';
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
  template(
    permissions: string,
    output: string,
  ): { sandbox: string | boolean; outputSpec: Readonly<Record<string, unknown>> };
  bind(options: ToolchainOptions): BoundToolchain;
}

interface BoundToolchain {
  probe(executable: unknown, debug: boolean): Readonly<Record<string, string>>;
  prepare(request: Launch): Pick<SupervisorCommand, 'executable' | 'args' | 'env'> & {
    readonly capture?:
      | { stdoutPath: string; stdoutByteLimit: number }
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
        if (CODEX_HOME) {
          const auth = join(home, 'auth.json');
          copyFileSync(join(CODEX_HOME, 'auth.json'), auth);
          chmodSync(auth, 0o600);
        }
        return {
          ...isolatedCodexCommand(executable, spec.args, workspace.path, control),
          env: { ...secrets, CODEX_HOME: home },
          ...capture,
        };
      },
    };
  },
};

const agy: AgentAdapter = {
  plugin: agyPlugin,
  scope: 'agy',
  credentialNames: ['AGY_HOME', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  home: AGY_HOME,
  privatePath: credentials => credentials.AGY_HOME,
  validateCredentials: requireAgyDebugCredentials,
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
        const confirmed = (envelope.toolPermissions?.agy as { readRoots?: unknown } | undefined)
          ?.readRoots;
        if (JSON.stringify(confirmed) !== JSON.stringify(roots))
          throw new Error('AGY read roots changed after confirmation');
        const env = stageAgyHome(workspace.path, credentials, debug);
        const command = debug
          ? isolatedAgyCommand(executable, spec.args, workspace.path, roots, false, control)
          : { executable, args: spec.args };
        return {
          ...command,
          env,
          capture: {
            stdoutPath: join(workspace.managedPath ?? workspace.path, AGY_RESULT),
            stdoutByteLimit: AGY_RESULT_LIMIT,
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
