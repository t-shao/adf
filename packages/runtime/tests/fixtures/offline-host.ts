import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionCapabilities, ManagedProcessResult, RunnerPlugin } from '@adf/plugin-sdk';
import * as protocol from '@adf/protocol';
import { RpcFault } from '@adf/protocol';
import { vi } from 'vitest';
import type { DriverOptions, DriverService } from '../../src/driver.js';
import { AGY_RESULT } from '../../src/execution/agy-toolchain.js';
import { agyPlugin } from '../../src/plugins/agy.js';
import { codexPlugin } from '../../src/plugins/codex.js';
import { PluginRegistry } from '../../src/plugins/registry.js';
import { routerPlugin } from '../../src/plugins/router.js';
import { shellEvaluatorPlugin } from '../../src/plugins/shell-evaluator.js';
import { shellExecPlugin } from '../../src/plugins/shell-exec.js';

/**
 * Test-only synthetic host. This is NOT an OS backend: it cannot form or
 * launch an Agent command, and real capability checks remain unchanged.
 * Only pre-registered synthetic tool facts and data responses are modeled.
 * The original plugins still compile, materialize inputs, collect and verify
 * their outputs and the actual Runtime persists all events and CAS pins.
 */
export const FIXTURE_ISOLATION = 'fixture-agent-no-os';
export const fixtureHostEnabled = process.env.ADF_TEST_PROFILE !== 'system';

type AgentReply = {
  readonly files?: Readonly<Record<string, string>>;
  readonly agyResponse?: unknown;
};
type AgentFixture = {
  readonly adapter: 'codex' | 'agy';
  readonly version: string;
  readonly digest: string;
  readonly reply: (input: {
    instructions: string;
    hasIncumbent: boolean;
    readInput: (name: 'baseline' | 'draft') => string;
  }) => AgentReply;
};
type MeasurementFixture = {
  readonly minimum?: number;
  readonly diagnostic?: string;
  readonly alwaysPass?: boolean;
  readonly allowedScores?: readonly number[];
  readonly constantScore?: number;
  readonly scoresByCandidate?: Readonly<Record<string, number>>;
  readonly equality?: boolean;
  readonly metric?: string;
  readonly failureCategory?: 'correctness_failed' | 'candidate_compile_error';
};
const agents = new Map<string, AgentFixture>();
const verifiers = new Map<string, MeasurementFixture>();
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function registerOfflineAgent(
  executable: string,
  adapter: AgentFixture['adapter'],
  version: string,
  reply: AgentFixture['reply'],
): void {
  agents.set(realpathSync(executable), {
    adapter,
    version,
    digest: digest(readFileSync(executable)),
    reply,
  });
}

export function hasOfflineAgent(executable: string): boolean {
  try {
    return agents.has(realpathSync(executable));
  } catch {
    return false;
  }
}

export function registerNumericVerifier(script: string, measurement: MeasurementFixture): void {
  verifiers.set(digest(script), measurement);
}

function registeredAgent(executable: string, adapter: AgentFixture['adapter']): AgentFixture {
  const path = realpathSync(executable);
  const fixture = agents.get(path);
  if (!fixture || fixture.adapter !== adapter || digest(readFileSync(path)) !== fixture.digest) {
    throw new RpcFault('validation_failed', 'Unknown or changed synthetic agent fixture');
  }
  return fixture;
}

function denyAgentLaunch(): never {
  throw new RpcFault('debug_isolation_refused', 'Synthetic host never launches Agent commands');
}

function fixtureCredentials(
  adapter: 'codex' | 'agy',
  credentials: Readonly<Record<string, string>>,
) {
  const valid =
    adapter === 'codex'
      ? !credentials.CODEX_HOME &&
        ['fixture', 'offline-fixture'].includes(credentials.OPENAI_API_KEY ?? '')
      : !credentials.AGY_HOME && credentials.GOOGLE_API_KEY === 'offline-agy-fixture';
  if (!valid) {
    throw new RpcFault(
      'debug_isolation_refused',
      'Synthetic host requires explicit fixture credentials',
    );
  }
}

const completed: ManagedProcessResult = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  durationMs: 0,
  stdoutPreview: '',
  stderrPreview: '',
};

async function materialize(capabilities: ExecutionCapabilities, path: string, content: string) {
  const blob = await capabilities.putBlobBytes(Buffer.from(content));
  await capabilities.materializeBlobToWorkspace(blob.digest, path);
}

function fixtureAgent(plugin: RunnerPlugin, adapter: AgentFixture['adapter']): RunnerPlugin {
  return {
    ...plugin,
    execute: (envelope, capabilities) =>
      plugin.execute(envelope, {
        ...capabilities,
        runManagedProcess: async spec => {
          if (spec.executable !== envelope.payload.executable || spec.candidateBuildRelative) {
            throw new Error('Unexpected synthetic agent command');
          }
          const fixture = registeredAgent(spec.executable, adapter);
          const response = fixture.reply({
            instructions: spec.stdin ?? envelope.instructions ?? '',
            hasIncumbent: existsSync(join(capabilities.workspaceDir, 'incumbent')),
            readInput: name => readFileSync(join(capabilities.workspaceDir, name), 'utf8'),
          });
          for (const [path, content] of Object.entries(response.files ?? {})) {
            await materialize(capabilities, path, content);
          }
          if (adapter === 'agy') {
            // The real collector consumes only the private, host-managed response file.
            writeFileSync(
              join(capabilities.workspaceDir, AGY_RESULT),
              JSON.stringify(response.agyResponse),
              {
                flag: 'wx',
                mode: 0o600,
              },
            );
          }
          return completed;
        },
      }),
  };
}

function fixtureEvaluator(): RunnerPlugin {
  return {
    ...shellEvaluatorPlugin,
    execute: (envelope, capabilities) =>
      shellEvaluatorPlugin.execute(envelope, {
        ...capabilities,
        runManagedProcess: async spec => {
          const config = envelope.payload.config as {
            evalSpecDigest: string;
            candidatePort: string;
          };
          const manifest = await capabilities.resolveVerifiedEvalManifest(config.evalSpecDigest);
          const fixture = verifiers.get(manifest.verifierDigest);
          const candidate = envelope.inputs.find(
            input => input.consumerPort === config.candidatePort,
          );
          if (!fixture || !candidate || spec.candidateBuildRelative !== 'build') {
            throw new Error('Unknown synthetic verifier fixture');
          }
          const value = await capabilities.readBlobUtf8(candidate.ref.digest);
          const scores = fixture.scoresByCandidate;
          const score = fixture.equality
            ? 1
            : scores
              ? Object.hasOwn(scores, value)
                ? scores[value]
                : undefined
              : (fixture.constantScore ?? Number(value));
          if (
            !fixture.equality &&
            !scores &&
            fixture.constantScore === undefined &&
            !/^-?\d+$/.test(value.trim())
          ) {
            throw new Error('Expected numeric fixture data');
          }
          const passed = fixture.equality
            ? value === (await capabilities.readBlobUtf8(manifest.referenceOutputDigest))
            : typeof score === 'number' &&
              (fixture.alwaysPass ||
                (fixture.allowedScores
                  ? fixture.allowedScores.includes(score)
                  : score >= (fixture.minimum ?? 0)));
          if (fixture.diagnostic !== undefined) {
            await materialize(capabilities, 'build/diagnostic.txt', fixture.diagnostic);
          }
          await materialize(
            capabilities,
            'handoff/result.json',
            JSON.stringify({
              hardGatePassed: passed,
              metrics: passed ? { [fixture.metric ?? 'score']: score } : {},
              ...(!passed && fixture.failureCategory
                ? { failureCategory: fixture.failureCategory }
                : {}),
              ...(fixture.diagnostic !== undefined
                ? { diagnosticsRelativePath: 'build/diagnostic.txt' }
                : {}),
            }),
          );
          return completed;
        },
      }),
  };
}

/** Evaluator-only fixture: real Runtime, real agent admission, no host module substitution. */
export function offlineEvaluationRegistry(): PluginRegistry {
  return new PluginRegistry([
    routerPlugin,
    shellExecPlugin,
    fixtureEvaluator(),
    codexPlugin,
    agyPlugin,
  ]);
}

let loadFixture: Promise<typeof DriverService> | undefined;
async function loadSyntheticDriver(fresh: boolean): Promise<typeof DriverService> {
  // Module substitution is confined to the Vitest fixture import graph.
  // No CLI/RPC/configuration option can select this path. In particular, the
  // actual isolation probes are never replaced with a successful probe.
  // Runtime's own tests may already have loaded the real Driver class. Keep
  // the existing protocol error identity while loading a separate fixture graph.
  if (fresh) {
    vi.resetModules();
    vi.doMock('@adf/protocol', () => protocol);
  }
  vi.doMock('../../src/execution/isolation.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../../src/execution/isolation.js')>()),
    requireAgentIsolation: () => FIXTURE_ISOLATION,
    isolatedAgentCommand: denyAgentLaunch,
  }));
  vi.doMock('../../src/execution/codex-toolchain.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../../src/execution/codex-toolchain.js')>()),
    requireCodexDebugCredentials: (credentials: Readonly<Record<string, string>>) =>
      fixtureCredentials('codex', credentials),
    probeCodex: (executable: string) => ({
      codexExecutable: executable,
      codexVersion: registeredAgent(executable, 'codex').version,
    }),
    isolatedCodexCommand: denyAgentLaunch,
  }));
  vi.doMock('../../src/execution/agy-toolchain.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../../src/execution/agy-toolchain.js')>()),
    requireAgyDebugCredentials: (credentials: Readonly<Record<string, string>>) =>
      fixtureCredentials('agy', credentials),
    AgyVersionProbe: class {
      probe(executable: string) {
        return {
          agyExecutable: executable,
          agyVersion: registeredAgent(executable, 'agy').version,
        };
      }
    },
    isolatedAgyCommand: denyAgentLaunch,
    stageAgyHome: denyAgentLaunch,
  }));
  try {
    return (await import('../../src/driver.js')).DriverService;
  } finally {
    vi.doUnmock('../../src/execution/isolation.js');
    vi.doUnmock('../../src/execution/codex-toolchain.js');
    vi.doUnmock('../../src/execution/agy-toolchain.js');
    if (fresh) vi.doUnmock('@adf/protocol');
  }
}

export async function offlineDriver(options: DriverOptions, fresh = false): Promise<DriverService> {
  if (options.registry) throw new Error('Synthetic host owns its fixture-only plugin registry');
  loadFixture ??= loadSyntheticDriver(fresh);
  const SyntheticDriver = await loadFixture;
  return new SyntheticDriver({
    ...options,
    allowSystemCodex: false,
    registry: new PluginRegistry([
      routerPlugin,
      shellExecPlugin,
      fixtureEvaluator(),
      fixtureAgent(codexPlugin, 'codex'),
      fixtureAgent(agyPlugin, 'agy'),
    ]),
  });
}
