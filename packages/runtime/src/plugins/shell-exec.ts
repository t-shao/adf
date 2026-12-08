import { isAbsolute, join, posix } from 'node:path';
import type { ArtifactPointer, ArtifactRef, CompiledEnvelope, PortSpec } from '@adf/kernel';
import {
  computeEnvelopeDigest,
  type ExecutionCapabilities,
  type ManagedProcessResult,
  type PluginCompileInput,
  type PluginDiagnostic,
  type PluginExecuteResult,
  type RunnerPlugin,
} from '@adf/plugin-sdk';

interface OutputSpec {
  readonly kind: 'text' | 'json' | 'file' | 'git-ref';
  readonly relativePath: string;
  readonly schemaRef?: string;
  readonly repoId?: string;
}

interface ShellConfig {
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
  readonly inputFiles?: Readonly<Record<string, string>>;
  readonly outputSpecs: Readonly<Record<string, OutputSpec>>;
  readonly successOutcome: string;
  readonly nonZeroExitOutcome?: string;
}

export function normalizeSafeRelative(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    return undefined;
  }
  const path = value.replace(/\\/g, '/');
  const normalized = posix.normalize(path).replace(/\/$/, '');
  if (
    posix.isAbsolute(path) ||
    /^[A-Za-z]:/.test(normalized) ||
    path.split('/').some(part => part === '..' || part.startsWith('.adf-')) ||
    normalized === '.' ||
    normalized === '..' ||
    !normalized
  ) {
    return undefined;
  }
  return normalized;
}

export function safeRelative(value: unknown): value is string {
  return normalizeSafeRelative(value) !== undefined;
}

export function pointers(envelope: CompiledEnvelope): ArtifactPointer[] {
  return envelope.inputs.map(({ ref }) => ({
    id: ref.id,
    version: ref.version,
    digest: ref.digest,
  }));
}

export function compileShell(input: PluginCompileInput): CompiledEnvelope {
  const envelope = {
    plugin: input.runner,
    inputs: input.bindings,
    ...(input.logicalWorkspaceSpec ? { workspaceSpec: input.logicalWorkspaceSpec } : {}),
    ...(input.permissionPolicy ? { toolPermissions: input.permissionPolicy } : {}),
    payload: {
      config: input.config,
      outputsSpec: input.outputsSpec,
      frozenToolchainFacts: input.frozenToolchainFacts ?? {},
    },
  };
  return { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) };
}

function validate(
  config: ShellConfig,
  outputs: Readonly<Record<string, PortSpec>>,
  outcomes: readonly string[],
  inputs: Readonly<Record<string, PortSpec>>,
): PluginDiagnostic[] {
  const validOutput = (port: string, output: OutputSpec) =>
    output &&
    safeRelative(output.relativePath) &&
    ['text', 'json', 'file', 'git-ref'].includes(output.kind) &&
    output.kind === outputs[port]?.kind &&
    output.schemaRef === outputs[port]?.schemaRef &&
    (output.kind !== 'git-ref' || typeof output.repoId === 'string');
  if (
    typeof config.executable !== 'string' ||
    !config.executable.length ||
    (!isAbsolute(config.executable) &&
      !['clang++', 'clang', 'cc', 'c++', 'python3', 'node', 'git'].includes(config.executable)) ||
    !Array.isArray(config.args) ||
    !config.args.every(arg => typeof arg === 'string') ||
    (config.timeoutMs !== undefined &&
      (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0)) ||
    !config.outputSpecs ||
    Object.keys(config.outputSpecs).length !== Object.keys(outputs).length ||
    !Object.entries(config.outputSpecs).every(([port, output]) => validOutput(port, output)) ||
    !outcomes.includes(config.successOutcome) ||
    (config.nonZeroExitOutcome !== undefined && !outcomes.includes(config.nonZeroExitOutcome)) ||
    !Object.entries(config.inputFiles ?? {}).every(
      ([port, path]) => Object.hasOwn(inputs, port) && safeRelative(path),
    )
  ) {
    return [{ code: 'invalid_shell_exec_config', message: 'Invalid plugin configuration' }];
  }
  return [];
}

function configOf(envelope: CompiledEnvelope): ShellConfig {
  return envelope.payload.config as unknown as ShellConfig;
}

async function collect(
  envelope: CompiledEnvelope,
  result: ManagedProcessResult,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  const config = configOf(envelope);
  const outcome = result.exitCode === 0 ? config.successOutcome : config.nonZeroExitOutcome;
  if (result.timedOut || result.signal || result.exitCode === null || !outcome) {
    return { status: 'failed', error: 'shell_process_failed' };
  }
  try {
    const outputs: Record<string, ArtifactRef> = {};
    for (const [port, spec] of Object.entries(config.outputSpecs)) {
      if (spec.kind === 'git-ref') {
        if (!capabilities.publishGitSnapshot || !spec.repoId) {
          throw new Error('Git snapshot unavailable');
        }
        outputs[port] = {
          ...(await capabilities.publishGitSnapshot(spec.repoId, spec.relativePath, port)),
          parents: pointers(envelope),
          ...(spec.schemaRef ? { schemaRef: spec.schemaRef } : {}),
        };
        continue;
      }
      const blob = await capabilities.putBlobFromWorkspace(spec.relativePath);
      if (spec.kind !== 'file') {
        const text = await capabilities.readBlobUtf8(blob.digest);
        if (spec.kind === 'json') {
          JSON.parse(text);
        }
      }
      outputs[port] = {
        ...capabilities.allocateArtifactPointer(port, blob.digest),
        kind: spec.kind,
        producerAttemptId: capabilities.attemptId,
        parents: pointers(envelope),
        ...(spec.schemaRef ? { schemaRef: spec.schemaRef } : {}),
      };
    }
    return { status: 'succeeded', outcome, outputs };
  } catch (error) {
    return { status: 'failed', error: String(error) };
  }
}

async function execute(
  envelope: CompiledEnvelope,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  const config = configOf(envelope);
  const replacements = new Map<string, string>([['workspaceDir', capabilities.workspaceDir]]);
  for (const [port, path] of Object.entries(config.inputFiles ?? {})) {
    const binding = envelope.inputs.find(input => input.consumerPort === port);
    if (!binding) {
      continue;
    }
    const materialized =
      binding.ref.kind === 'git-ref'
        ? await capabilities.materializeGitRef?.(binding.ref, path)
        : await capabilities.materializeBlobToWorkspace(binding.ref.digest, path);
    if (!materialized) {
      throw new Error('Could not materialize input');
    }
    replacements.set(`input.${port}`, materialized);
  }
  for (const [port, output] of Object.entries(config.outputSpecs)) {
    replacements.set(`output.${port}`, join(capabilities.workspaceDir, output.relativePath));
  }
  const args = config.args.map(arg =>
    arg.replace(/\{\{([^{}]+)\}\}/g, (_, name: string) => {
      const value = replacements.get(name);
      if (value === undefined) {
        throw new Error('Unknown shell placeholder');
      }
      return value;
    }),
  );
  const result = await capabilities.runManagedProcess({
    executable: config.executable,
    args,
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  });
  return collect(envelope, result, capabilities);
}

export const shellExecPlugin: RunnerPlugin = {
  id: 'shell-exec',
  version: 1,
  validateConfig: (config, { node }) =>
    validate(config as unknown as ShellConfig, node.outputs, node.outcomes, node.inputs),
  compile: compileShell,
  execute,
  collectResult: collect,
};
