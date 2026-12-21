import { createHash } from 'node:crypto';
import { canonicalJson } from '@adf/kernel';
import {
  type FeedbackPolicy,
  fields,
  isDigest,
  memoryName,
  memoryTopics,
  strategyIds,
} from './scope.js';

export interface MemoryScope {
  readonly project: string;
  readonly workflow: string;
  readonly role: string;
}

/** Owner-approved projection only. Never pass raw logs, credentials or holdout data. */
export interface DevelopmentEvidence extends MemoryScope {
  readonly partition: 'development';
  readonly runId: string;
  readonly reportDigest: string;
  readonly fact: string;
}

/** A measured implementation with one or more verifier-attested strategies. */
export interface StrategyEvidence {
  readonly candidateDigest: string;
  readonly generatorEnvelopeDigest: string;
  readonly evalSpecDigest: string;
  readonly strategies: readonly string[];
  /** Automatic feedback is for one report. Custom projections may aggregate several. */
  readonly measurement?: {
    readonly hardPassed: boolean;
    readonly metric: string;
    readonly direction: 'maximize' | 'minimize';
    readonly value?: number;
  };
}

export interface MemorySelection {
  readonly workflow: string;
  readonly role: string;
  readonly topics: readonly string[];
}

export interface MemoryObservation extends MemorySelection, Omit<DevelopmentEvidence, 'project'> {
  readonly summary: string;
  readonly taskDigest?: string;
  /** Local holdout exclusion for an entry resource whose task has other inputs. */
  readonly sourceDigest?: string;
  readonly attemptId?: string;
  /** For evaluations without strategy labels. Stored separately to keep v1 document IDs stable. */
  readonly evalSpecDigest?: string;
  readonly implementation?: StrategyEvidence;
}

export type RunFeedback = Pick<
  MemoryObservation,
  'attemptId' | 'reportDigest' | 'summary' | 'fact' | 'evalSpecDigest' | 'implementation'
>;

export interface FeedbackDocument
  extends DevelopmentEvidence,
    Omit<MemoryObservation, 'evalSpecDigest' | 'sourceDigest'> {
  readonly kind: 'fact' | 'correction';
  readonly supersedes?: string;
}

export interface SourcedFeedback {
  readonly id: string;
  readonly document: FeedbackDocument;
}

export interface DevelopmentExport {
  readonly partition: 'development';
  readonly documents: readonly SourcedFeedback[];
  readonly evidenceRunIds: readonly string[];
  readonly digest: string;
}

export function developmentExport(documents: readonly SourcedFeedback[]): DevelopmentExport {
  // Stream the canonical array so large projects need no second copy of the entire history.
  const hash = createHash('sha256').update('[');
  const runs = new Set<string>();
  for (const [index, item] of documents.entries()) {
    if (index) hash.update(',');
    hash.update(canonicalJson(item));
    runs.add(item.document.runId);
  }
  return {
    partition: 'development',
    evidenceRunIds: [...runs],
    documents,
    digest: hash.update(']').digest('hex'),
  };
}

export function implementationOf(
  policy: FeedbackPolicy,
  input: MemoryObservation,
): StrategyEvidence | undefined {
  const value = input.implementation;
  if (value === undefined) return;
  if (
    input.workflow !== 'compiler-opt' ||
    input.role !== 'generate' ||
    !input.attemptId ||
    !fields(value, [
      'candidateDigest',
      'generatorEnvelopeDigest',
      'evalSpecDigest',
      'strategies',
      'measurement',
    ]) ||
    ![value.candidateDigest, value.generatorEnvelopeDigest, value.evalSpecDigest].every(isDigest)
  )
    throw new Error('Invalid compiler strategy attribution');
  const result = value.measurement;
  if (
    result !== undefined &&
    (!fields(result, ['hardPassed', 'metric', 'direction', 'value']) ||
      typeof result.hardPassed !== 'boolean' ||
      typeof result.metric !== 'string' ||
      !/^[a-zA-Z0-9_.-]{1,64}$/.test(result.metric) ||
      !['maximize', 'minimize'].includes(result.direction) ||
      (result.value !== undefined && !Number.isFinite(result.value)))
  )
    throw new Error('Invalid compiler strategy measurement');
  return { ...value, strategies: strategyIds(value.strategies, policy.strategyMetrics ?? []) };
}

export const validText = (text: string, limit: number) =>
  typeof text === 'string' &&
  !!text.trim() &&
  !text.includes('\0') &&
  Buffer.byteLength(text) <= limit;

export function projectDocument(
  policy: FeedbackPolicy,
  input: MemoryObservation,
  supersedes?: string,
): FeedbackDocument {
  const { workflow, role, runId, partition, reportDigest, summary, fact, taskDigest, attemptId } =
    input;
  if (
    partition !== 'development' ||
    ('project' in input && input.project !== policy.project) ||
    !memoryName(workflow) ||
    !memoryName(role) ||
    !validText(runId, 160) ||
    !validText(summary, 512) ||
    !validText(fact, 4096) ||
    !isDigest(reportDigest) ||
    (input.evalSpecDigest !== undefined &&
      (!isDigest(input.evalSpecDigest) ||
        !attemptId ||
        (input.implementation !== undefined &&
          input.implementation?.evalSpecDigest !== input.evalSpecDigest))) ||
    (taskDigest !== undefined && !isDigest(taskDigest)) ||
    (input.sourceDigest !== undefined && (!taskDigest || !isDigest(input.sourceDigest))) ||
    (attemptId !== undefined && !validText(attemptId, 160))
  ) {
    throw new Error('Invalid development feedback');
  }
  const implementation = implementationOf(policy, input);
  return {
    project: policy.project,
    workflow,
    role,
    topics: memoryTopics(input.topics, policy.topics),
    partition,
    runId,
    reportDigest,
    summary,
    fact,
    ...(implementation === undefined ? {} : { implementation }),
    ...(taskDigest === undefined ? {} : { taskDigest }),
    ...(attemptId === undefined ? {} : { attemptId }),
    ...(supersedes === undefined ? { kind: 'fact' } : { kind: 'correction', supersedes }),
  };
}
