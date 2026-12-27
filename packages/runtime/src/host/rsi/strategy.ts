import { computeCanonicalDigest as digest } from '@adf/kernel';
import type { DevelopmentExport, MemorySelection, SourcedFeedback } from '../feedback/evidence.js';
import { isDigest, memoryName, memoryTopics, strategyIds } from '../feedback/scope.js';

export interface StrategyRule {
  readonly strategy: string;
  readonly metric: string;
  readonly direction: 'maximize' | 'minimize';
  /** Every measurement must strictly beat this value. */
  readonly trialThreshold: number;
  /** Each independent candidate's median must at least meet this target. */
  readonly medianThreshold: number;
  readonly minTasks: number;
  readonly minCandidatesPerTask: number;
  readonly minTrials: number;
}

export interface StrategyScope extends MemorySelection {
  readonly project: string;
  readonly rule: StrategyRule;
}

interface Candidate {
  runId: string;
  taskDigest: string;
  evalSpecDigest: string;
  candidate: string;
}
interface Trials extends Candidate {
  generator: string;
  values: number[];
  documentIds: string[];
}

function median(values: number[]) {
  const sorted = values.toSorted((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : sorted[mid - 1]! / 2 + sorted[mid]! / 2;
}

function check(scope: StrategyScope) {
  const { rule, project, workflow, role } = scope;
  strategyIds([rule.strategy]);
  if (
    ![project, workflow, role].every(memoryName) ||
    !memoryName(rule.metric) ||
    !['maximize', 'minimize'].includes(rule.direction) ||
    ![rule.trialThreshold, rule.medianThreshold].every(Number.isFinite) ||
    ![rule.minTasks, rule.minCandidatesPerTask, rule.minTrials].every(
      count => Number.isSafeInteger(count) && count > 0,
    )
  )
    throw new Error('Invalid development nomination rule');
}

/** Verify a detached export, including all supplied content and run identities. */
export function assessStrategy(
  scope: StrategyScope,
  evidence: DevelopmentExport,
  roster?: readonly Candidate[],
) {
  const { documents, evidenceRunIds } = evidence;
  if (
    evidence.partition !== 'development' ||
    digest(documents) !== evidence.digest ||
    digest(evidenceRunIds) !== digest([...new Set(documents.map(item => item.document.runId))]) ||
    documents.some(item => digest(item.document) !== item.id)
  )
    throw new Error('Invalid development export');
  return assessMeasurements(scope, documents, roster);
}

const blocked = (reason: string) => ({ eligible: false as const, reason });

/** Pure, replayable assessment. With a preregistered roster require every trial, in roster order. */
export function assessMeasurements(
  scope: StrategyScope,
  documents: Iterable<SourcedFeedback>,
  roster?: readonly Candidate[],
) {
  check(scope);
  const { rule } = scope;
  const topics = memoryTopics(scope.topics);
  const direction = rule.direction === 'maximize' ? 1 : -1;
  const expected = roster && new Map(roster.map(item => [item.runId, item]));
  if (expected && expected.size !== roster?.length) return blocked('duplicate_run');
  if (roster && new Set(roster.map(run => run.candidate)).size !== roster.length)
    return blocked('reused_candidate');
  const candidates = new Map<string, Trials>();
  const reports = new Set<string>();
  const attempts = new Set<string>();
  for (const { document, id } of documents) {
    const { implementation, runId, taskDigest, attemptId, reportDigest } = document;
    const run = expected?.get(runId);
    if (
      document.project !== scope.project ||
      document.partition !== 'development' ||
      document.workflow !== scope.workflow ||
      document.role !== scope.role ||
      document.contractDigest !== scope.contractDigest ||
      !Array.isArray(document.topics) ||
      document.topics.length !== topics.length ||
      !topics.every((topic, index) => document.topics[index] === topic) ||
      document.kind !== 'fact' ||
      !runId ||
      !attemptId ||
      !isDigest(reportDigest) ||
      !isDigest(taskDigest) ||
      !implementation ||
      !isDigest(implementation.generatorEnvelopeDigest) ||
      !isDigest(implementation.candidateDigest) ||
      !isDigest(implementation.evalSpecDigest) ||
      implementation.strategies.length !== 1 ||
      implementation.strategies[0] !== rule.strategy ||
      (expected &&
        (!run ||
          taskDigest !== run.taskDigest ||
          implementation.candidateDigest !== run.candidate ||
          implementation.evalSpecDigest !== run.evalSpecDigest))
    )
      return blocked('scope_or_attribution');
    if (reports.has(reportDigest)) return blocked('duplicate_report');
    // A worker attempt is unique within a run directory. The project run ID spans directories.
    const attempt = JSON.stringify([runId, attemptId]);
    if (attempts.has(attempt)) return blocked('duplicate_attempt');
    reports.add(reportDigest);
    attempts.add(attempt);
    const { measurement, candidateDigest, evalSpecDigest, generatorEnvelopeDigest } =
      implementation;
    if (
      measurement?.hardPassed !== true ||
      measurement.metric !== rule.metric ||
      measurement.direction !== rule.direction ||
      measurement.value === undefined ||
      !Number.isFinite(measurement.value) ||
      direction * measurement.value <= direction * rule.trialThreshold
    )
      return blocked('negative_or_missing_result');
    const trials: Trials = candidates.get(candidateDigest) ?? {
      runId,
      taskDigest,
      candidate: candidateDigest,
      evalSpecDigest,
      generator: generatorEnvelopeDigest,
      values: [],
      documentIds: [],
    };
    // Routine runs may independently rediscover the same code. Keep all its measurements
    // (including counterexamples), but count that implementation only once.
    if (trials.taskDigest !== taskDigest) return blocked('reused_candidate');
    if (roster && trials.generator !== generatorEnvelopeDigest) return blocked('mixed_generators');
    if (trials.evalSpecDigest !== evalSpecDigest) return blocked('mixed_evaluators');
    trials.values.push(measurement.value);
    trials.documentIds.push(id);
    candidates.set(candidateDigest, trials);
  }
  return coverage(rule, candidates, roster);
}

function coverage(
  rule: StrategyRule,
  candidates: Map<string, Trials>,
  roster?: readonly Candidate[],
) {
  const direction = rule.direction === 'maximize' ? 1 : -1;
  const tasks = new Map<string, { spec: string; count: number }>();
  const support = [];
  for (const { candidate } of roster ?? candidates.values()) {
    const trials = candidates.get(candidate);
    if (
      !trials ||
      trials.values.length < rule.minTrials ||
      (roster && trials.values.length !== rule.minTrials)
    )
      return blocked('incomplete_trials');
    const score = median(trials.values);
    if (direction * score < direction * rule.medianThreshold) return blocked('weak_effect');
    const task = tasks.get(trials.taskDigest) ?? { spec: trials.evalSpecDigest, count: 0 };
    if (task.spec !== trials.evalSpecDigest) return blocked('mixed_evaluators');
    task.count++;
    tasks.set(trials.taskDigest, task);
    support.push({ runId: trials.runId, score, documentIds: trials.documentIds });
  }
  if (
    tasks.size < rule.minTasks ||
    [...tasks.values()].some(task => task.count < rule.minCandidatesPerTask)
  )
    return blocked('insufficient_coverage');
  return { eligible: true as const, support };
}
