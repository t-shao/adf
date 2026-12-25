import { lstatSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  type ArtifactRef,
  type AssetRef,
  type CompiledEnvelope,
  canonicalJson,
  computeCanonicalDigest,
} from '@adf/kernel';
import {
  computeEnvelopeDigest,
  type ExecutionCapabilities,
  type ManagedProcessResult,
  type PluginCompileInput,
  type PluginExecuteResult,
  type RunnerPlugin,
} from '@adf/plugin-sdk';
import { agyProfileDirectory, supportsAgyProfile } from '../execution/agy-profile.js';
import {
  AGY_HOME,
  AGY_RESULT,
  AGY_RESULT_LIMIT,
  AGY_SCHEMA,
  AGY_SETTINGS,
  isAgyProfileId,
} from '../execution/agy-toolchain.js';
import { readBoundedPrivateFile } from '../storage/paths.js';
import { validateAgentBlob } from './agent-output.js';
import { normalizeSafeRelative, pointers } from './process-envelope.js';

export const DEFAULT_AGY_TIMEOUT_MS = 300_000;
const maxTimeoutMs = 900_000;

interface AgyOutput {
  readonly kind: 'file' | 'text' | 'json';
  readonly relativePath?: string;
  readonly fromResponse?: boolean;
  readonly responseKey?: string;
  readonly schemaRef?: string;
}

interface AgyConfig {
  readonly browserLogin?: true;
  readonly loginProfile?: string;
  readonly trajectory?: 'development';
  readonly executable?: string;
  readonly model?: string;
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly mode?: 'accept-edits' | 'auto' | 'plan';
  readonly sandbox?: true;
  readonly instructions?: string;
  readonly promptRef?: AssetRef;
  readonly memories?: readonly AssetRef[];
  readonly settings?: Readonly<Record<string, never>>;
  readonly jsonSchema?: Readonly<Record<string, unknown>>;
  readonly inputFiles?: Readonly<Record<string, string>>;
  readonly outputSpecs: Readonly<Record<string, AgyOutput>>;
  readonly successOutcome: string;
  readonly timeoutMs?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function validOutput(spec: AgyOutput): boolean {
  return Boolean(
    spec &&
      ['file', 'text', 'json'].includes(spec.kind) &&
      (spec.fromResponse === undefined || typeof spec.fromResponse === 'boolean') &&
      (spec.fromResponse === true
        ? spec.relativePath === undefined &&
          (spec.responseKey === undefined ||
            (typeof spec.responseKey === 'string' && !!spec.responseKey))
        : spec.responseKey === undefined && normalizeSafeRelative(spec.relativePath) !== undefined),
  );
}

function validConfig(
  config: AgyConfig,
  node: Parameters<RunnerPlugin['validateConfig']>[1]['node'],
): boolean {
  if (
    node.activationMode !== 'explicit' ||
    (config.browserLogin !== undefined && config.browserLogin !== true) ||
    (config.loginProfile !== undefined &&
      (!isAgyProfileId(config.loginProfile) || config.browserLogin || config.mode === 'auto')) ||
    (config.trajectory !== undefined && config.trajectory !== 'development') ||
    Object.keys(config).some(
      key =>
        ![
          'browserLogin',
          'loginProfile',
          'trajectory',
          'executable',
          'model',
          'effort',
          'mode',
          'sandbox',
          'instructions',
          'promptRef',
          'memories',
          'settings',
          'jsonSchema',
          'inputFiles',
          'outputSpecs',
          'successOutcome',
          'timeoutMs',
        ].includes(key),
    ) ||
    (config.executable !== undefined &&
      (typeof config.executable !== 'string' ||
        !(config.executable === 'agy' || isAbsolute(config.executable)))) ||
    (config.model !== undefined &&
      (typeof config.model !== 'string' || !config.model || config.model.startsWith('-'))) ||
    (config.effort !== undefined &&
      !['low', 'medium', 'high', 'xhigh', 'max'].includes(config.effort)) ||
    (config.mode !== undefined && !['accept-edits', 'auto', 'plan'].includes(config.mode)) ||
    (config.sandbox !== undefined && config.sandbox !== true) ||
    (config.instructions !== undefined && typeof config.instructions !== 'string') ||
    (config.promptRef !== undefined && !assetValid(config.promptRef)) ||
    (config.memories !== undefined &&
      (!Array.isArray(config.memories) || !config.memories.every(assetValid))) ||
    (config.settings !== undefined &&
      (!object(config.settings) || Object.keys(config.settings).length !== 0)) ||
    (config.jsonSchema !== undefined && !object(config.jsonSchema)) ||
    (config.timeoutMs !== undefined &&
      (!Number.isSafeInteger(config.timeoutMs) ||
        config.timeoutMs < 1000 ||
        config.timeoutMs > maxTimeoutMs)) ||
    !node.outcomes.includes(config.successOutcome) ||
    !object(config.outputSpecs) ||
    Object.keys(config.outputSpecs).length !== Object.keys(node.outputs).length ||
    (config.inputFiles !== undefined && !object(config.inputFiles))
  ) {
    return false;
  }
  return (
    Object.entries(config.outputSpecs).every(
      ([port, spec]) =>
        validOutput(spec) &&
        spec.kind === node.outputs[port]?.kind &&
        spec.schemaRef === node.outputs[port]?.schemaRef,
    ) &&
    Object.entries(config.inputFiles ?? {}).every(
      ([port, path]) =>
        Object.hasOwn(node.inputs, port) &&
        normalizeSafeRelative(path) !== undefined &&
        !Object.values(config.outputSpecs).some(
          spec => normalizeSafeRelative(spec.relativePath) === normalizeSafeRelative(path),
        ),
    )
  );
}

function body(input: PluginCompileInput, ref: AssetRef): string {
  const resolved = input.resolvedAssets[`${ref.id}@${ref.version}@${ref.digest}`];
  if (!resolved) {
    throw new Error('Unresolved AGY asset');
  }
  return resolved.content;
}

// Compile a deterministic template, then substitute only host-owned private paths at launch.
function settingsFor(config: AgyConfig, workspace?: string) {
  if (!config.loginProfile) return config.settings ?? {};
  const paths = [
    workspace ? agyProfileDirectory(config.loginProfile) : '{profile}',
    join(workspace ?? '{workspace}', AGY_HOME),
    join(workspace ?? '{workspace}', AGY_SETTINGS),
  ];
  if (paths.some(path => /[()*\n\r]/.test(path))) throw new Error('Unsafe AGY permission path');
  return {
    permissions: {
      deny: [
        'command(*)',
        'unsandboxed(*)',
        'mcp(*)',
        'read_url(*)',
        'execute_url(*)',
        'download_url(*)',
        ...paths.map(path => `read_file(${path})`),
      ],
    },
  };
}

function compile(input: PluginCompileInput): CompiledEnvelope {
  const config = input.config as unknown as AgyConfig;
  const agyVersion = input.frozenToolchainFacts?.agyVersion;
  if (!agyVersion) {
    throw new Error('AGY version not frozen by Runtime');
  }
  const settings = settingsFor(config);
  const readRoots = JSON.parse(input.frozenToolchainFacts?.agyReadRoots ?? '[]');
  if (
    config.loginProfile &&
    (input.runMode !== 'debug' ||
      !supportsAgyProfile(input.frozenToolchainFacts?.agentIsolation) ||
      readRoots.length)
  )
    throw new Error('AGY profiles require Seatbelt or Bubblewrap without extra read roots');
  const sections = [
    config.instructions ?? '',
    ...(config.promptRef ? [body(input, config.promptRef)] : []),
    ...(config.memories ?? []).map(ref => body(input, ref)),
    ...Object.entries(config.inputFiles ?? {})
      .filter(([port]) => input.bindings.some(binding => binding.consumerPort === port))
      .map(([port, path]) => `Input ${port}: ${normalizeSafeRelative(path)}`),
    ...Object.entries(config.outputSpecs).map(
      ([port, spec]) =>
        `Output ${port}: ${spec.fromResponse ? (spec.responseKey ?? 'response') : normalizeSafeRelative(spec.relativePath)}`,
    ),
  ];
  const envelope = {
    plugin: input.runner,
    inputs: input.bindings,
    instructions: sections.filter(Boolean).join('\n\n'),
    ...(config.promptRef ? { promptRef: config.promptRef } : {}),
    ...(config.memories ? { memories: config.memories } : {}),
    ...(input.logicalWorkspaceSpec ? { workspaceSpec: input.logicalWorkspaceSpec } : {}),
    toolPermissions: {
      ...input.permissionPolicy,
      agy: {
        ...(config.browserLogin && { browserLogin: true }),
        ...(config.loginProfile && { loginProfile: config.loginProfile }),
        ...(config.trajectory && { transcript: 'antigravity-cli' }),
        isolation:
          input.runMode === 'debug'
            ? (input.frozenToolchainFacts?.agentIsolation ?? 'unavailable')
            : 'attempt-workspace',
        sandbox: config.sandbox ?? true,
        addDirectories: false,
        slashCommands: false,
        readRoots,
      },
    },
    lateBoundNotes: [`agyVersion: ${agyVersion}`],
    payload: {
      config,
      agyVersion,
      executable: input.frozenToolchainFacts?.agyExecutable ?? 'agy',
      model: config.model ?? null,
      effort: config.effort ?? null,
      mode: config.mode ?? null,
      sandbox: config.sandbox ?? true,
      settingsDigest: computeCanonicalDigest(settings),
      jsonSchemaDigest: config.jsonSchema ? computeCanonicalDigest(config.jsonSchema) : null,
      outputsSpec: input.outputsSpec,
    },
  };
  return { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) };
}

function configOf(envelope: CompiledEnvelope): AgyConfig {
  return envelope.payload.config as unknown as AgyConfig;
}

function responseOf(raw: unknown, config: AgyConfig): unknown {
  if (!object(raw)) {
    throw new Error('Invalid AGY envelope');
  }
  if (
    raw.finished_reason === 'interrupted' ||
    raw.success === false ||
    raw.is_error === true ||
    raw.isError === true ||
    (raw.error !== undefined && raw.error !== null && raw.error !== false && raw.error !== '') ||
    (raw.status !== undefined && String(raw.status).toLowerCase() !== 'success') ||
    raw.type === 'error' ||
    (raw.type === 'result' && raw.subtype !== undefined && raw.subtype !== 'success')
  ) {
    throw new Error('AGY reported failure');
  }
  for (const key of ['structuredOutput', 'structured_output', 'response', 'result']) {
    if (Object.hasOwn(raw, key) && raw[key] !== null && raw[key] !== undefined) {
      return raw[key];
    }
  }
  if (
    raw.success === true ||
    String(raw.status).toLowerCase() === 'success' ||
    raw.subtype === 'success'
  ) {
    return undefined;
  }
  if (config.jsonSchema) {
    return raw;
  }
  throw new Error('Unrecognized AGY envelope');
}

function responseBytes(response: unknown, spec: AgyOutput): Buffer {
  let value = response;
  if (spec.responseKey !== undefined || spec.kind === 'json') {
    if (typeof value === 'string') {
      value = JSON.parse(value);
    }
  }
  if (spec.responseKey !== undefined) {
    if (!object(value) || !Object.hasOwn(value, spec.responseKey)) {
      throw new Error('Missing AGY response port');
    }
    value = value[spec.responseKey];
  }
  if (
    value === undefined ||
    (spec.kind !== 'json' && (typeof value !== 'string' || !value.length))
  ) {
    throw new Error('Invalid AGY response port');
  }
  return Buffer.from(spec.kind === 'json' ? canonicalJson(value) : String(value));
}

async function collect(
  envelope: CompiledEnvelope,
  result: ManagedProcessResult,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  if (result.exitCode !== 0 || result.signal || result.timedOut) {
    return { status: 'failed', error: 'agy_process_failed' };
  }
  try {
    const config = configOf(envelope);
    const bytes = readBoundedPrivateFile(
      join(capabilities.managedWorkspaceDir ?? capabilities.workspaceDir, AGY_RESULT),
      AGY_RESULT_LIMIT,
    );
    const terminal = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      config.trajectory &&
      (terminal?.event !== 'result' || terminal.result?.status !== 'SUCCESS')
    ) {
      throw new Error('Missing successful AGY terminal event');
    }
    const response = responseOf(config.trajectory ? terminal.result : terminal, config);
    const outputs: Record<string, ArtifactRef> = {};
    for (const [port, spec] of Object.entries(config.outputSpecs)) {
      const blob = spec.fromResponse
        ? await capabilities.putBlobBytes(responseBytes(response, spec))
        : await capabilities.putBlobFromWorkspace(normalizeSafeRelative(spec.relativePath)!);
      await validateAgentBlob(spec.kind, blob, capabilities);
      outputs[port] = {
        ...capabilities.allocateArtifactPointer(port, blob.digest),
        kind: spec.kind,
        producerAttemptId: capabilities.attemptId,
        parents: pointers(envelope),
        ...(spec.schemaRef ? { schemaRef: spec.schemaRef } : {}),
        meta: { agyVersion: String(envelope.payload.agyVersion) },
      };
    }
    return { status: 'succeeded', outcome: config.successOutcome, outputs };
  } catch {
    // Raw model output and CLI errors can contain credentials. Do not persist them in facts.
    return { status: 'failed', error: 'agy_invalid_result' };
  }
}

async function execute(
  envelope: CompiledEnvelope,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  const config = configOf(envelope);
  for (const [port, path] of Object.entries(config.inputFiles ?? {})) {
    const binding = envelope.inputs.find(binding => binding.consumerPort === port);
    if (!binding) {
      continue;
    }
    if (binding.ref.kind === 'git-ref') {
      throw new Error('AGY requires a readable blob input');
    }
    await capabilities.materializeBlobToWorkspace(
      binding.ref.digest,
      normalizeSafeRelative(path)!,
      { readOnly: true },
    );
  }
  for (const spec of Object.values(config.outputSpecs)) {
    if (
      !spec.fromResponse &&
      lstatSync(join(capabilities.workspaceDir, normalizeSafeRelative(spec.relativePath)!), {
        throwIfNoEntry: false,
      })
    ) {
      return { status: 'failed', error: 'agy_output_already_exists' };
    }
  }
  const settings = join(capabilities.workspaceDir, AGY_SETTINGS);
  const schema = join(capabilities.workspaceDir, AGY_SCHEMA);
  writeFileSync(settings, canonicalJson(settingsFor(config, capabilities.workspaceDir)), {
    flag: 'wx',
    mode: 0o400,
  });
  if (config.jsonSchema) {
    writeFileSync(schema, canonicalJson(config.jsonSchema), { flag: 'wx', mode: 0o400 });
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;
  const result = await capabilities.runManagedProcess({
    executable: String(envelope.payload.executable),
    args: [
      `--print=${envelope.instructions ?? ''}`,
      '--output-format',
      config.trajectory ? 'stream-json' : 'json',
      '--disable-slash-commands',
      '--settings',
      settings,
      '--print-timeout',
      `${Math.ceil(timeoutMs / 1000)}s`,
      ...(config.model ? ['--model', config.model] : []),
      ...(config.effort ? ['--effort', config.effort] : []),
      ...(config.mode ? ['--mode', config.mode] : []),
      '--sandbox',
      ...(config.jsonSchema ? ['--json-schema', schema] : []),
    ],
    timeoutMs,
  });
  return collect(envelope, result, capabilities);
}

export const agyPlugin: RunnerPlugin = {
  id: 'agy',
  version: 1,
  validateConfig: (config, { node }) =>
    validConfig(config as unknown as AgyConfig, node)
      ? []
      : [{ code: 'invalid_agy_config', message: 'Invalid AGY configuration' }],
  compile,
  execute,
  collectResult: collect,
};
