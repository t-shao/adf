import { resolve } from 'node:path';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import type { CompilerSeed, TaskInput, TaskPort, TaskPorts } from '@adf/runtime/host';
import type { Metric } from './analysis/model.js';
import { readMetrics } from './analysis/views.js';
import { type ForkMode, modes, type Origin } from './exploration.js';
import {
  choice,
  object,
  positiveInteger,
  string,
  strings,
  validateJson,
} from './templates/validation.js';

export interface TaskProfile {
  readonly name: string;
  readonly inputs: TaskPorts;
  readonly autonomous: readonly string[];
  readonly labels?: Record<string, Metric>;
  readonly guidance?: readonly string[];
  readonly evidence?: true;
  readonly explore?: readonly ForkMode[];
  readonly authorization?: string;
}

export interface TaskRequest {
  readonly inputs: Record<string, unknown>;
  readonly metadata: Record<string, unknown>;
  readonly budget?: { rounds: number };
}

export interface TaskManifest {
  readonly version: 'adf.task/v1';
  readonly profile: string;
  readonly revision: string;
  readonly inputDigest: string;
  /** Fixed comparison conditions, absent on tasks registered before analysis support. */
  readonly conditions?: string;
  readonly authority?: { readonly scope: string; readonly grant: string };
  readonly explore?: { modes: readonly ForkMode[]; maxRounds: number; ports: string };
  readonly origin?: Origin;
  readonly seed?: CompilerSeed;
  readonly inputs: readonly TaskInput[];
  readonly metadata: Record<string, unknown>;
  readonly budget: { rounds: number };
  readonly autonomous: readonly string[];
  readonly labels?: Record<string, Metric>;
  readonly guidance?: readonly string[];
  readonly evidence?: true;
}

function port(root: string, raw: unknown): TaskPort {
  const input = object(raw, 'input', ['kind', 'roles', 'entry', 'mode', 'root']);
  const kind = choice(input.kind, 'kind', ['text', 'json', 'file', 'directory', 'git'] as const);
  const entry = input.entry === true;
  const roles = strings(input.roles ?? [], 'roles');
  const mode = choice(input.mode ?? 'snapshot', 'mode', ['snapshot', 'reference'] as const);
  const local = ['file', 'directory', 'git'].includes(kind);
  if (
    (input.entry !== undefined && typeof input.entry !== 'boolean') ||
    (!entry && !roles.length) ||
    roles.length !== new Set(roles).size ||
    (entry && kind === 'directory') ||
    local !== (input.root !== undefined) ||
    (mode === 'reference' && !['file', 'directory'].includes(kind))
  )
    throw new Error(
      'Expected one entry file or an explicit list of input roles and a valid storage mode',
    );
  return {
    kind,
    entry,
    roles,
    mode,
    ...(local ? { root: resolve(root, string(input.root, 'root')) } : {}),
  };
}

export function ownerTask(name: string, root: string, raw: unknown): TaskProfile {
  const task = object(raw, 'task', [
    'inputs',
    'autonomous',
    'authorization',
    'metrics',
    'guidance',
    'evidence',
    'explore',
  ]);
  const ports = Object.entries(object(task.inputs ?? {}, 'inputs')).map(([key, value]) => {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(key)) throw new Error('Invalid task input name');
    return [key, port(root, value)] as const;
  });
  if (
    ports.length > 32 ||
    ports.filter(([, input]) => input.entry).length > 1 ||
    new Set(ports.map(([key]) => key.toLowerCase())).size !== ports.length
  )
    throw new Error('Too many or conflicting task inputs');
  const autonomous = strings(task.autonomous ?? [], 'autonomous');
  if (autonomous.length !== new Set(autonomous).size) throw new Error('Duplicate autonomous role');
  if (task.evidence !== undefined && typeof task.evidence !== 'boolean')
    throw new Error('Expected a boolean evidence grant');
  const explore =
    task.explore === undefined
      ? undefined
      : strings(task.explore, 'explore').map(value => choice(value, 'explore', modes));
  if (
    explore &&
    (!explore.length || new Set(explore).size !== explore.length || task.evidence !== true)
  )
    throw new Error('Exploration requires published round evidence and distinct modes');
  const guidance = task.guidance === undefined ? undefined : strings(task.guidance, 'guidance');
  if (guidance && (!guidance.length || new Set(guidance).size !== guidance.length))
    throw new Error('Specify one or more distinct Agent roles for guidance');
  const authorization =
    task.authorization === undefined ? undefined : string(task.authorization, 'authorization');
  if (authorization && (!autonomous.length || !/^[a-f0-9]{64}$/.test(authorization)))
    throw new Error('Invalid task authorization');
  return {
    name,
    inputs: Object.fromEntries(ports),
    ...(task.metrics === undefined ? {} : { labels: readMetrics(task.metrics) }),
    autonomous,
    ...(authorization ? { authorization } : {}),
    ...(guidance ? { guidance } : {}),
    ...(task.evidence === true ? { evidence: true } : {}),
    ...(explore ? { explore } : {}),
  };
}

export function taskRequest(params: Record<string, unknown>): TaskRequest | undefined {
  if (!['inputs', 'metadata', 'budget'].some(key => Object.hasOwn(params, key))) return;
  try {
    const inputs = object(params.inputs === undefined ? {} : params.inputs, 'inputs');
    const metadata = object(params.metadata === undefined ? {} : params.metadata, 'metadata');
    validateJson(inputs);
    validateJson(metadata);
    if (
      Buffer.byteLength(canonicalJson(metadata)) > 16 * 1024 ||
      Buffer.byteLength(canonicalJson(inputs)) > 4 * 1024 * 1024
    )
      throw new Error('Task input too large');
    const budget =
      params.budget === undefined
        ? undefined
        : { rounds: positiveInteger(object(params.budget, 'budget', ['rounds']).rounds, 'rounds') };
    return { inputs, metadata, ...(budget ? { budget } : {}) };
  } catch {
    throw new RpcFault('invalid_params', 'Invalid inputs, metadata or budget');
  }
}

export function submission(params: Record<string, unknown>) {
  if (
    Object.keys(params).some(
      key => !['profile', 'idempotencyKey', 'inputs', 'metadata', 'budget'].includes(key),
    )
  )
    throw new RpcFault('invalid_params', 'Unsupported request field');
  const { profile, idempotencyKey } = params;
  if (
    typeof profile !== 'string' ||
    typeof idempotencyKey !== 'string' ||
    !idempotencyKey ||
    idempotencyKey.includes('\0') ||
    idempotencyKey.length > 160
  )
    throw new RpcFault('invalid_params', 'Invalid profile or idempotency key');
  const task = taskRequest(params);
  return { profile, key: idempotencyKey, ...(task ? { task } : {}) };
}

export function taskSummary(task: TaskManifest, expose = Boolean(task.evidence)) {
  return {
    profile: task.profile,
    ...(expose && task.explore
      ? { explore: { modes: task.explore.modes, maxRounds: task.explore.maxRounds } }
      : {}),
    ...(task.origin ? { origin: task.origin } : {}),
    ...(expose && task.evidence ? { evidence: true } : {}),
    ...(task.labels ? { labels: task.labels } : {}),
    revision: task.revision,
    metadata: task.metadata,
    budget: task.budget,
    autonomous: task.autonomous,
    inputDigest: task.inputDigest,
    reproducible: task.inputs.every(input => input.verified),
    inputs: task.inputs.map(({ name, kind, mode, sha256, verified, commit }) => ({
      name,
      kind,
      mode,
      sha256,
      verified,
      ...(commit ? { commit } : {}),
    })),
  };
}

export function inputIdentity(source: string, inputs: readonly TaskInput[]) {
  return digest([source, inputs.map(({ name, sha256, commit }) => [name, sha256, commit ?? null])]);
}
