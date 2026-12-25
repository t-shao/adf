import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ArtifactRef, AssetRef, CompiledEnvelope } from '@adf/kernel';
import {
  computeEnvelopeDigest,
  type ExecutionCapabilities,
  MAX_MANAGED_STDIN_BYTES,
  type ManagedProcessResult,
  type PluginCompileInput,
  type PluginExecuteResult,
  type RunnerPlugin,
} from '@adf/plugin-sdk';
import { type AgentMemory, memoryPort, validMemoryPort } from './agent-memory.js';
import { validateAgentBlob } from './agent-output.js';
import { inlineArguments, inlineOutputs } from './codex-inline.js';
import { archiveSession, codexFailure } from './codex-session.js';
import { normalizeSafeRelative, pointers } from './process-envelope.js';

export const DEFAULT_CODEX_TIMEOUT_MS = 300_000;
const lastMessage = 'codex-last-message.txt';

interface CodexOutput {
  readonly kind: 'file' | 'text' | 'json';
  readonly relativePath?: string;
  readonly fromLastMessage?: boolean;
  readonly schemaRef?: string;
}

interface CodexConfig {
  readonly archiveSession?: true;
  readonly trajectory?: 'development';
  readonly memory?: unknown;
  readonly executable?: string;
  readonly sandbox?: 'read-only' | 'workspace-write';
  readonly model?: string;
  readonly promptRef?: AssetRef;
  readonly instructions?: string;
  readonly skills?: CompiledEnvelope['skills'];
  readonly memories?: readonly AssetRef[];
  readonly inputFiles?: Readonly<Record<string, string>>;
  readonly inline?: boolean;
  readonly stdinInputs?: readonly string[];
  readonly outputSpecs: Readonly<Record<string, CodexOutput>>;
  readonly successOutcome: string;
  readonly timeoutMs?: number;
}

function assetValid(value: AssetRef): boolean {
  return Boolean(
    value &&
      typeof value.id === 'string' &&
      Number.isSafeInteger(value.version) &&
      typeof value.digest === 'string' &&
      /^[0-9a-f]{64}$/.test(value.digest),
  );
}

function validConfig(
  config: CodexConfig,
  node: Parameters<RunnerPlugin['validateConfig']>[1]['node'],
): boolean {
  if (
    node.activationMode !== 'explicit' ||
    (config.archiveSession !== undefined && config.archiveSession !== true) ||
    (config.trajectory !== undefined &&
      (config.trajectory !== 'development' || config.archiveSession === true)) ||
    (config.memory !== undefined &&
      !validMemoryPort(node.inputs, config.inputFiles, config.stdinInputs)) ||
    (config.executable !== undefined &&
      (typeof config.executable !== 'string' ||
        !(config.executable === 'codex' || isAbsolute(config.executable)))) ||
    (config.sandbox !== undefined && !['read-only', 'workspace-write'].includes(config.sandbox)) ||
    (config.model !== undefined &&
      (typeof config.model !== 'string' || !config.model || config.model.startsWith('-'))) ||
    (config.instructions !== undefined && typeof config.instructions !== 'string') ||
    (config.promptRef !== undefined && !assetValid(config.promptRef)) ||
    (config.skills !== undefined &&
      (!Array.isArray(config.skills) ||
        !config.skills.every(
          skill => assetValid(skill) && ['required', 'optional'].includes(skill.mode),
        ))) ||
    (config.memories !== undefined &&
      (!Array.isArray(config.memories) || !config.memories.every(assetValid))) ||
    (config.stdinInputs !== undefined &&
      (!Array.isArray(config.stdinInputs) ||
        new Set(config.stdinInputs).size !== config.stdinInputs.length ||
        !config.stdinInputs.every(
          port =>
            typeof port === 'string' &&
            Object.hasOwn(node.inputs, port) &&
            node.inputs[port]?.kind !== 'git-ref' &&
            !Object.hasOwn(config.inputFiles ?? {}, port),
        ))) ||
    (config.timeoutMs !== undefined &&
      (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0)) ||
    !node.outcomes.includes(config.successOutcome) ||
    !config.outputSpecs ||
    (config.inline !== undefined &&
      (config.inline !== true ||
        config.sandbox !== 'read-only' ||
        !config.stdinInputs?.length ||
        config.stdinInputs.length + Number(config.memory !== undefined) !==
          Object.keys(node.inputs).length ||
        config.stdinInputs.includes(memoryPort) ||
        Object.keys(config.inputFiles ?? {}).length !== 0 ||
        !Object.keys(config.outputSpecs).length ||
        !Object.values(config.outputSpecs).every(spec => spec?.fromLastMessage === true))) ||
    Object.keys(config.outputSpecs).length !== Object.keys(node.outputs).length
  ) {
    return false;
  }
  return (
    Object.entries(config.outputSpecs).every(
      ([port, spec]) =>
        spec &&
        ['file', 'text', 'json'].includes(spec.kind) &&
        spec.kind === node.outputs[port]?.kind &&
        spec.schemaRef === node.outputs[port]?.schemaRef &&
        (spec.fromLastMessage === undefined || typeof spec.fromLastMessage === 'boolean') &&
        (spec.fromLastMessage === true
          ? spec.relativePath === undefined
          : normalizeSafeRelative(spec.relativePath) !== undefined &&
            normalizeSafeRelative(spec.relativePath) !== lastMessage),
    ) &&
    Object.entries(config.inputFiles ?? {}).every(
      ([port, path]) =>
        Object.hasOwn(node.inputs, port) &&
        normalizeSafeRelative(path) !== undefined &&
        normalizeSafeRelative(path) !== lastMessage &&
        !Object.values(config.outputSpecs).some(
          spec => normalizeSafeRelative(spec.relativePath) === normalizeSafeRelative(path),
        ),
    )
  );
}

function body(input: PluginCompileInput, ref: AssetRef): string {
  const resolved = input.resolvedAssets[`${ref.id}@${ref.version}@${ref.digest}`];
  if (!resolved) {
    throw new Error('Unresolved Codex asset');
  }
  return resolved.content;
}

function compile(input: PluginCompileInput, run?: AgentMemory): CompiledEnvelope {
  const config = input.config as unknown as CodexConfig;
  if (config.memory !== undefined && !run) throw new Error('Missing approved memory run');
  const memory =
    config.memory === undefined
      ? undefined
      : run!.authorize(input.nodeId, input.bindings, config.memory);
  const codexVersion = input.frozenToolchainFacts?.codexVersion;
  if (!codexVersion) {
    throw new Error('Codex version not frozen by Runtime');
  }
  const finalOutput = config.inline ? 'JSON field of the same name' : 'final message';
  const sections = [
    config.inline
      ? 'All inputs are supplied inline. Return an object with one string per declared output. Use raw contents without Markdown fences.'
      : '',
    config.instructions ?? '',
    ...(config.promptRef ? [body(input, config.promptRef)] : []),
    ...(config.skills ?? []).map(ref => body(input, ref)),
    ...(config.memories ?? []).map(ref => body(input, ref)),
    memory?.catalog ?? '',
    ...Object.entries(config.inputFiles ?? {})
      .filter(([port]) => input.bindings.some(binding => binding.consumerPort === port))
      .map(([port, path]) => `Input ${port}: ${normalizeSafeRelative(path)}`),
    ...(config.stdinInputs ?? [])
      .filter(port => input.bindings.some(binding => binding.consumerPort === port))
      .map(port => `Input ${port}: supplied inline below. Use these contents directly.`),
    ...Object.entries(config.outputSpecs).map(
      ([port, spec]) =>
        `Output ${port}: ${spec.fromLastMessage ? finalOutput : normalizeSafeRelative(spec.relativePath)}`,
    ),
  ];
  const envelope = {
    plugin: input.runner,
    inputs: input.bindings,
    instructions: sections.filter(Boolean).join('\n\n'),
    ...(config.promptRef ? { promptRef: config.promptRef } : {}),
    ...(config.skills ? { skills: config.skills } : {}),
    ...(config.memories ? { memories: config.memories } : {}),
    ...(input.logicalWorkspaceSpec ? { workspaceSpec: input.logicalWorkspaceSpec } : {}),
    toolPermissions: {
      ...input.permissionPolicy,
      ...(memory
        ? { memory: { role: input.nodeId, digest: memory.digest, limits: memory.limits } }
        : {}),
      codex: {
        sandbox: config.sandbox ?? 'workspace-write',
        ...(input.runMode === 'debug'
          ? { isolation: input.frozenToolchainFacts?.agentIsolation ?? 'unavailable' }
          : {}),
      },
    },
    lateBoundNotes: [`codexVersion: ${codexVersion}`],
    payload: {
      config,
      codexVersion,
      executable: input.frozenToolchainFacts?.codexExecutable ?? 'codex',
      outputsSpec: input.outputsSpec,
    },
  };
  return { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) };
}

function configOf(envelope: CompiledEnvelope): CodexConfig {
  return envelope.payload.config as unknown as CodexConfig;
}

async function stdinPrompt(
  envelope: CompiledEnvelope,
  ports: readonly string[],
  capabilities: ExecutionCapabilities,
): Promise<string> {
  let prompt = envelope.instructions ?? '';
  for (const port of ports) {
    const binding = envelope.inputs.find(input => input.consumerPort === port);
    if (!binding) continue;
    if (binding.ref.kind === 'git-ref') {
      throw new Error('Codex stdin input requires a readable UTF-8 blob');
    }
    const heading = `\n\n[Input ${port} contents]\n`;
    const footer = `\n[End of input ${port}]`;
    const remaining = MAX_MANAGED_STDIN_BYTES - Buffer.byteLength(prompt + heading + footer);
    if (remaining < 0) throw new Error('Codex stdin prompt exceeds byte limit');
    const bytes = await capabilities.readBlobBytes(binding.ref.digest, remaining);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    prompt += heading + text + footer;
  }
  return prompt;
}

async function collect(
  envelope: CompiledEnvelope,
  result: ManagedProcessResult,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  const config = configOf(envelope);
  if (result.exitCode !== 0 || result.signal || result.timedOut) {
    return {
      status: 'failed',
      error: codexFailure(result, Boolean(config.archiveSession || config.trajectory)),
    };
  }
  try {
    const outputs: Record<string, ArtifactRef> = {};
    const fields = config.inline
      ? await inlineOutputs(Object.keys(config.outputSpecs), lastMessage, capabilities)
      : undefined;
    for (const [port, spec] of Object.entries(config.outputSpecs)) {
      const blob = fields
        ? await capabilities.putBlobBytes(fields.get(port)!)
        : await capabilities.putBlobFromWorkspace(
            spec.fromLastMessage ? lastMessage : normalizeSafeRelative(spec.relativePath)!,
          );
      if (spec.fromLastMessage && blob.byteLength === 0) {
        throw new Error('Empty Codex final message');
      }
      await validateAgentBlob(spec.kind, blob, capabilities);
      outputs[port] = {
        ...capabilities.allocateArtifactPointer(port, blob.digest),
        kind: spec.kind,
        producerAttemptId: capabilities.attemptId,
        parents: pointers(envelope),
        ...(spec.schemaRef ? { schemaRef: spec.schemaRef } : {}),
        meta: { codexVersion: String(envelope.payload.codexVersion) },
      };
    }
    const session =
      config.archiveSession && result.stdoutPreview
        ? await archiveSession(result, envelope.envelopeDigest, capabilities)
        : {};
    return { status: 'succeeded', outcome: config.successOutcome, outputs, ...session };
  } catch (error) {
    return { status: 'failed', error: String(error) };
  }
}

async function execute(
  envelope: CompiledEnvelope,
  capabilities: ExecutionCapabilities,
  memory?: AgentMemory,
): Promise<PluginExecuteResult> {
  const config = configOf(envelope);
  if (config.memory !== undefined && !memory) throw new Error('Missing approved memory run');
  for (const [port, path] of Object.entries(config.inputFiles ?? {})) {
    const binding = envelope.inputs.find(binding => binding.consumerPort === port);
    if (!binding) {
      continue;
    }
    if (binding.ref.kind === 'git-ref') {
      throw new Error('Codex requires a readable blob input');
    }
    await capabilities.materializeBlobToWorkspace(
      binding.ref.digest,
      normalizeSafeRelative(path)!,
      { readOnly: true },
    );
  }
  for (const path of [
    lastMessage,
    ...Object.values(config.outputSpecs)
      .filter(spec => !spec.fromLastMessage)
      .map(spec => normalizeSafeRelative(spec.relativePath)!),
  ]) {
    if (lstatSync(join(capabilities.workspaceDir, path), { throwIfNoEntry: false })) {
      return { status: 'failed', error: 'codex_output_already_exists' };
    }
  }
  const stdin = config.stdinInputs?.length
    ? await stdinPrompt(envelope, config.stdinInputs, capabilities)
    : undefined;
  const inlineArgs = config.inline
    ? await inlineArguments(Object.keys(config.outputSpecs), capabilities)
    : [];
  const server =
    memory && config.memory !== undefined
      ? await memory.start(envelope, capabilities.attemptId)
      : undefined;
  try {
    const result = await capabilities.runManagedProcess({
      executable: String(envelope.payload.executable),
      args: [
        'exec',
        ...(config.archiveSession || config.trajectory ? ['--json'] : []),
        ...(server ? ['-c', `mcp_servers.memory={url="${server.url}", required=true}`] : []),
        ...inlineArgs,
        '--skip-git-repo-check',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '-s',
        config.sandbox ?? 'workspace-write',
        '-C',
        capabilities.workspaceDir,
        '-o',
        join(capabilities.workspaceDir, lastMessage),
        ...(config.model ? ['-m', config.model] : []),
        ...(stdin === undefined ? ['--', envelope.instructions ?? ''] : ['-']),
      ],
      ...(stdin === undefined ? {} : { stdin }),
      timeoutMs: config.timeoutMs ?? DEFAULT_CODEX_TIMEOUT_MS,
    });
    return collect(envelope, result, capabilities);
  } finally {
    server?.close();
  }
}

export const codexPlugin: RunnerPlugin = {
  id: 'codex',
  version: 1,
  validateConfig: (config, { node }) =>
    validConfig(config as unknown as CodexConfig, node)
      ? []
      : [{ code: 'invalid_codex_config', message: 'Invalid Codex configuration' }],
  compile,
  execute,
  collectResult: collect,
};

export function codexWithMemory(memory: AgentMemory): RunnerPlugin {
  return {
    ...codexPlugin,
    compile: input => compile(input, memory),
    execute: (envelope, capabilities) => execute(envelope, capabilities, memory),
  };
}
