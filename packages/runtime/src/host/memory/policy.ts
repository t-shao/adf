import { isAbsolute } from 'node:path';
import type { MemoryLimits } from '../../plugins/agent-memory.js';
import {
  type FeedbackPolicy,
  fields,
  memoryName,
  memoryTopics,
  strategyIds,
} from '../feedback/scope.js';

export interface HindsightOptions {
  readonly baseUrl: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs?: number;
}

/** Only the owner can select storage, outbound transfer and budgets. */
export interface MemoryPolicy extends FeedbackPolicy {
  readonly directory: string;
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

function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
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
