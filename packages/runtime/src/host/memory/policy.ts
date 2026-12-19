import { isAbsolute } from 'node:path';
import type { ExecStepNode } from '@adf/kernel';
import { admittedAgent } from '../runner-identities.js';

export interface MemoryLimits {
  readonly entries: number;
  readonly catalogBytes: number;
  readonly recallCalls: number;
  readonly recallBytes: number;
}

export interface HindsightOptions {
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs?: number;
}

/** Only the owner can select storage, outbound transfer and budgets. */
export interface MemoryPolicy {
  readonly project: string;
  readonly directory: string;
  readonly topics: readonly string[];
  /** Exact verifier flags adf.strategy.<id> eligible for projection, off by default. */
  readonly strategyMetrics?: readonly string[];
  readonly limits?: Partial<MemoryLimits>;
  readonly allowExport?: boolean;
  readonly hindsight?: HindsightOptions;
}

const defaults: MemoryLimits = {
  entries: 5,
  catalogBytes: 2048,
  recallCalls: 3,
  recallBytes: 8192,
};

export function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key))
  );
}

function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function memoryName(name: unknown): name is string {
  return typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(name);
}

export function memoryTopics(value: unknown, allowed?: readonly string[]): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 64 ||
    new Set(value).size !== value.length ||
    !value.every(topic => memoryName(topic) && (!allowed || allowed.includes(topic)))
  ) {
    throw new Error('Invalid or unauthorized memory topics');
  }
  return [...value].sort();
}

export function strategyIds(value: unknown, allowed?: readonly string[]): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 12 ||
    new Set(value).size !== value.length ||
    !value.every(
      id =>
        typeof id === 'string' &&
        /^[a-z][a-z0-9-]{0,47}$/.test(id) &&
        (!allowed || allowed.includes(id)),
    )
  ) {
    throw new Error('Invalid or unauthorized memory strategy metrics');
  }
  return [...value].sort();
}

function validHindsight(value: unknown): value is HindsightOptions {
  if (
    !fields(value, ['baseUrl', 'apiKeyEnv', 'timeoutMs']) ||
    typeof value.baseUrl !== 'string' ||
    !URL.canParse(value.baseUrl)
  )
    return false;
  const url = new URL(value.baseUrl);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
    (value.apiKeyEnv === undefined ||
      (typeof value.apiKeyEnv === 'string' && /^[A-Z_][A-Z_0-9]*$/.test(value.apiKeyEnv))) &&
    (value.timeoutMs === undefined || bounded(value.timeoutMs, 1, 120000))
  );
}

export function memoryPolicy(value: unknown) {
  if (
    !fields(value, [
      'project',
      'directory',
      'topics',
      'limits',
      'allowExport',
      'hindsight',
      'strategyMetrics',
    ]) ||
    !memoryName(value.project) ||
    typeof value.directory !== 'string' ||
    !isAbsolute(value.directory) ||
    value.directory.includes('\0') ||
    (value.allowExport !== undefined && typeof value.allowExport !== 'boolean') ||
    (value.hindsight !== undefined &&
      (!validHindsight(value.hindsight) || value.allowExport !== true)) ||
    (value.limits !== undefined && !fields(value.limits, Object.keys(defaults)))
  ) {
    throw new Error('Invalid owner memory policy');
  }
  const limits = { ...defaults, ...value.limits };
  if (
    !bounded(limits.entries, 1, 20) ||
    !bounded(limits.catalogBytes, 256, 8192) ||
    !bounded(limits.recallCalls, 1, 10) ||
    !bounded(limits.recallBytes, 512, 65536)
  ) {
    throw new Error('Invalid memory limits');
  }
  return {
    project: value.project,
    directory: value.directory,
    topics: memoryTopics(value.topics),
    ...(value.strategyMetrics === undefined
      ? {}
      : { strategyMetrics: strategyIds(value.strategyMetrics) }),
    limits,
    allowExport: value.allowExport === true,
    ...(value.hindsight === undefined ? {} : { hindsight: { ...value.hindsight } }),
  };
}

export const memoryPort = 'adfMemory';

/** The port and allowed topics are part of exact-node authorization. */
export function withMemory(node: ExecStepNode, declaration: unknown): ExecStepNode {
  if (
    admittedAgent(node.runner)?.id !== 'codex' ||
    !fields(declaration, ['topics']) ||
    Object.hasOwn(node.inputs, memoryPort) ||
    node.config.memory !== undefined
  ) {
    throw new Error('Invalid memory declaration or runner');
  }
  const topics = memoryTopics(declaration.topics);
  return {
    ...node,
    inputs: { ...node.inputs, [memoryPort]: { kind: 'json', required: true } },
    config: { ...node.config, memory: { topics } },
  };
}

export function declaredTopics(node: ExecStepNode, allowed: readonly string[]) {
  const { memory, inputFiles, stdinInputs } = node.config;
  if (
    !fields(memory, ['topics']) ||
    admittedAgent(node.runner)?.id !== 'codex' ||
    node.inputs[memoryPort]?.kind !== 'json' ||
    !node.inputs[memoryPort]?.required ||
    Object.hasOwn(inputFiles ?? {}, memoryPort) ||
    (Array.isArray(stdinInputs) && stdinInputs.includes(memoryPort))
  ) {
    throw new Error('Invalid memory input');
  }
  return memoryTopics(memory.topics, allowed);
}
