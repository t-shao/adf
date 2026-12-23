import type { ExperimentArm } from '@adf/experiment';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { fields, isDigest, memoryName } from '../feedback/scope.js';

export interface RuleGate {
  readonly kind: 'workflow';
  readonly rule: string;
  readonly evalSpecDigest: string;
}

interface Result {
  readonly passed: boolean;
  readonly metrics: Readonly<Record<string, number>>;
}

export interface VerifiedComparison {
  readonly baseline: Result;
  readonly proposed: Result;
}
interface Decision {
  readonly decision: 'accept' | 'reject';
  /** A static reason code, without case contents. */
  readonly reason: string;
}
export interface WorkflowRule {
  readonly id: string;
  /** Owner-supplied digest of the trusted module, its dependencies and fixed configuration. */
  readonly revision: string;
  readonly allowFailedBaseline?: boolean;
  readonly requiredMetrics?: readonly string[];
  readonly evaluate: (pairs: readonly VerifiedComparison[]) => Decision;
}

/** Only an in-process owner can register code. Persist the binding, never executable text. */
export class RuleRegistry {
  private readonly rules = new Map<string, { target: string; rule: WorkflowRule }>();

  register(target: string, input: WorkflowRule) {
    const { id, revision, allowFailedBaseline = false, requiredMetrics = [], evaluate } = input;
    if (
      !memoryName(id) ||
      !isDigest(revision) ||
      typeof evaluate !== 'function' ||
      typeof allowFailedBaseline !== 'boolean' ||
      !Array.isArray(requiredMetrics) ||
      !requiredMetrics.every(memoryName) ||
      new Set(requiredMetrics).size !== requiredMetrics.length
    )
      throw new Error('Invalid trusted workflow rule');
    const source = Function.prototype.toString.call(evaluate);
    if (source.includes('[native code]')) throw new Error('Expected an inspectable workflow rule');
    const key = digest([
      'adf.workflow-rule/v1',
      target,
      id,
      revision,
      allowFailedBaseline,
      requiredMetrics,
      source,
    ]);
    this.rules.set(key, {
      target,
      rule: { id, revision, allowFailedBaseline, requiredMetrics: [...requiredMetrics], evaluate },
    });
    return { kind: 'workflow' as const, rule: key };
  }

  lookup(target: string, gate: RuleGate) {
    const entry = this.rules.get(gate.rule);
    if (!entry || entry.target !== target)
      throw new Error('Missing or changed trusted workflow rule');
    return entry.rule;
  }
}

function result({ evaluation }: ExperimentArm): Result {
  return Object.freeze({
    passed: evaluation.hardPassed,
    metrics: Object.freeze({ ...evaluation.metrics }),
  });
}

const reject = (reason: string): Decision => ({ decision: 'reject', reason });

/** Run once for the complete roster, after attribution and deduplication. */
export function decide(
  rule: WorkflowRule,
  arms: readonly { baseline: ExperimentArm; proposed: ExperimentArm }[],
): Decision {
  const samples: VerifiedComparison[] = [];
  for (const { baseline, proposed } of arms) {
    if (!proposed.evaluation.hardPassed) return reject('proposed_hard_gate_failed');
    if (
      !baseline.evaluation.hardPassed &&
      (!rule.allowFailedBaseline ||
        baseline.report.evalReport?.failureCategory !== 'correctness_failed')
    )
      return reject('baseline_hard_gate_failed');
    for (const field of rule.requiredMetrics ?? []) {
      if (
        !Object.hasOwn(baseline.evaluation.metrics, field) ||
        !Object.hasOwn(proposed.evaluation.metrics, field)
      )
        return reject('missing_metric');
    }
    samples.push(Object.freeze({ baseline: result(baseline), proposed: result(proposed) }));
  }
  try {
    const decision = rule.evaluate(Object.freeze(samples));
    if (decision instanceof Promise) {
      void decision.catch(() => {});
      return reject('rule_error');
    }
    if (
      fields(decision, ['decision', 'reason']) &&
      (decision.decision === 'accept' || decision.decision === 'reject') &&
      typeof decision.reason === 'string' &&
      /^[a-z][a-z0-9_]{0,79}$/.test(decision.reason)
    )
      return { decision: decision.decision, reason: decision.reason };
  } catch {
    // Never include exceptions or holdout contents in the publication journal.
  }
  return reject('rule_error');
}
