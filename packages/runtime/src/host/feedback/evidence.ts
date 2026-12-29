import { createHash } from 'node:crypto';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import {
  evaluationGrants,
  type FeedbackPolicy,
  fields,
  isDigest,
  memoryName,
  memoryTopics,
  strategyIds,
  validProposal,
  validText,
} from './scope.js';

export interface MemoryScope {
  /** Registered workflow revision and frozen evaluation conditions. */
  readonly contractDigest?: string;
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
  readonly contractDigest?: string;
  readonly workflow: string;
  readonly role: string;
  readonly topics: readonly string[];
}

/** The author's note is data, never verifier evidence or a successful strategy label. */
export interface AttemptContext {
  readonly proposal?: string;
  readonly metrics?: Readonly<Record<string, number>>;
}

function validMetrics(value: unknown, names: readonly string[]): value is Record<string, number> {
  return (
    fields(value, names) &&
    Object.keys(value).length > 0 &&
    Object.values(value).every(Number.isFinite)
  );
}

export function attemptContext(
  policy: FeedbackPolicy,
  input: MemoryObservation,
): AttemptContext | undefined {
  const { context } = input;
  if (context === undefined) return;
  const { context: allowed } = evaluationGrants(policy, input.workflow, input.role);
  if (
    !allowed ||
    !input.attemptId ||
    !fields(context, ['proposal', 'metrics']) ||
    (context.proposal === undefined && context.metrics === undefined)
  )
    throw new Error('Unauthorized memory context');
  const { proposal, metrics } = context;
  if (proposal !== undefined && (!allowed.includeStrategy || !validProposal(proposal)))
    throw new Error('Invalid strategy note');
  if (metrics !== undefined && !validMetrics(metrics, allowed.metrics ?? []))
    throw new Error('Invalid attempt context metrics');
  return { ...(proposal && { proposal }), ...(metrics && { metrics: { ...metrics } }) };
}

/** Minimal link to the exact registered development trial. No artifact body or trace. */
export interface TrialLink {
  readonly producerId: string;
  readonly port: string;
  readonly candidateDigest: string;
  readonly nodeDigest: string;
  readonly outcome: 'pass' | 'reject';
}

export interface MemoryObservation extends MemorySelection, Omit<DevelopmentEvidence, 'project'> {
  readonly summary: string;
  readonly trial?: TrialLink;
  /** Downstream verification of a candidate that consumed this role's work. */
  readonly upstream?: { readonly recipientAttempt: string; readonly outcome: 'pass' | 'reject' };
  readonly context?: AttemptContext;
  readonly taskDigest?: string;
  /** Local holdout exclusion for an entry resource whose task has other inputs. */
  readonly sourceDigest?: string;
  /** Owner-pinned run manifest. Local attribution only, never part of exported evidence. */
  readonly manifestDigest?: string;
  readonly attemptId?: string;
  /** For evaluations without strategy labels. Stored separately to keep v1 document IDs stable. */
  readonly evalSpecDigest?: string;
  readonly implementation?: StrategyEvidence;
}

export type RunFeedback = Pick<
  MemoryObservation,
  | 'context'
  | 'trial'
  | 'upstream'
  | 'attemptId'
  | 'reportDigest'
  | 'summary'
  | 'fact'
  | 'evalSpecDigest'
  | 'implementation'
>;

export interface FeedbackDocument
  extends DevelopmentEvidence,
    Omit<MemoryObservation, 'evalSpecDigest' | 'sourceDigest' | 'manifestDigest'> {
  readonly kind: 'fact' | 'correction';
  readonly supersedes?: string;
}

/** Same evaluation and measured fields, without treating their values as interchangeable. */
export function comparisonGroup(document: FeedbackDocument, spec?: string) {
  const metrics = document.context?.metrics;
  const evaluation = document.implementation?.evalSpecDigest ?? spec;
  if (document.kind !== 'fact' || !document.taskDigest || !metrics || !evaluation) return;
  return digest([document.topics, evaluation, Object.keys(metrics).sort()]);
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
  const { strategyMetrics } = evaluationGrants(policy, input.workflow, input.role);
  if (
    !strategyMetrics ||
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
  return { ...value, strategies: strategyIds(value.strategies, strategyMetrics) };
}

export function projectDocument(
  policy: FeedbackPolicy,
  input: MemoryObservation,
  supersedes?: string,
): FeedbackDocument {
  const {
    workflow,
    role,
    runId,
    partition,
    reportDigest,
    summary,
    fact,
    taskDigest,
    attemptId,
    contractDigest,
    trial,
    upstream,
  } = input;
  if (
    partition !== 'development' ||
    (contractDigest !== undefined && !isDigest(contractDigest)) ||
    (upstream !== undefined &&
      (trial !== undefined ||
        !contractDigest ||
        !attemptId ||
        !taskDigest ||
        !fields(upstream, ['recipientAttempt', 'outcome']) ||
        !validText(upstream.recipientAttempt, 160) ||
        !['pass', 'reject'].includes(upstream.outcome))) ||
    (trial !== undefined &&
      (!contractDigest ||
        !attemptId ||
        !taskDigest ||
        !fields(trial, ['producerId', 'candidateDigest', 'nodeDigest', 'outcome', 'port']) ||
        !memoryName(trial.port) ||
        !validText(trial.producerId, 160) ||
        !isDigest(trial.candidateDigest) ||
        !isDigest(trial.nodeDigest) ||
        !['pass', 'reject'].includes(trial.outcome))) ||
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
    (input.manifestDigest !== undefined && !isDigest(input.manifestDigest)) ||
    (taskDigest !== undefined && !isDigest(taskDigest)) ||
    (input.sourceDigest !== undefined && (!taskDigest || !isDigest(input.sourceDigest))) ||
    (attemptId !== undefined && !validText(attemptId, 160))
  ) {
    throw new Error('Invalid development feedback');
  }
  const implementation = implementationOf(policy, input);
  const context = attemptContext(policy, input);
  if (context && (supersedes || !(implementation || input.evalSpecDigest)))
    throw new Error('Missing context attribution');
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
    ...(contractDigest && { contractDigest }),
    ...(trial && { trial }),
    ...(upstream && { upstream }),
    ...(context ? { context } : {}),
    ...(implementation === undefined ? {} : { implementation }),
    ...(taskDigest === undefined ? {} : { taskDigest }),
    ...(attemptId === undefined ? {} : { attemptId }),
    ...(supersedes === undefined ? { kind: 'fact' } : { kind: 'correction', supersedes }),
  };
}
