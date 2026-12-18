export interface EvolutionProposal {
  readonly proposalId: string;
  readonly baselineBundleDigest: string;
  readonly proposedBundleDigest: string;
  readonly targetChangeSummary: string;
  readonly evidenceRunIds: readonly string[];
  readonly evalSpecDigest: string;
}

export interface EvalGateSpec {
  readonly gateId: string;
  readonly evalSpecDigest: string;
  readonly objectiveMetric: string;
  readonly direction: 'maximize' | 'minimize';
  readonly minImprovement: number;
  /** Absolute limits for the proposed result, independent of the ranking objective. */
  readonly limits?: readonly {
    readonly metric: string;
    readonly direction: 'at_least' | 'at_most';
    readonly value: number;
  }[];
  readonly requireBaselineHardGatePass?: boolean; // 默认 true
}

export interface EvalGateVerdict {
  readonly gateId: string;
  readonly decision: 'accept' | 'reject';
  readonly reasonCode:
    | 'improved'
    | 'invalid_report'
    | 'eval_spec_mismatch'
    | 'baseline_hard_gate_failed'
    | 'proposed_hard_gate_failed'
    | 'missing_metric'
    | 'metric_limit_failed'
    | 'insufficient_improvement';
  readonly baselineScore?: number;
  readonly proposedScore?: number;
  readonly delta?: number;
  readonly message: string;
}
