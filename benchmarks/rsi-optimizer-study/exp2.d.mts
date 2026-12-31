import type { StudyHost, StudyReport } from './runner.mjs';
import type { Budget } from './study.mjs';

interface DevelopmentResult {
  sequence: number;
  scores: Record<string, number | null>;
  hardPassed: Record<string, boolean | null>;
}

interface Measurement {
  hardGatePassed: boolean;
  failureCategory?: string | null;
  speedup: number | null;
}

interface ArmReport extends Pick<StudyReport, 'searchRestarts' | 'searchRestarted'> {
  arm: StudyHost['arm'];
  status: string;
  verdict?: string;
  sequence?: number;
  budgetSpent: Budget;
  elapsedMs: number;
  editTelemetry: StudyReport['editTelemetry'];
  developmentResults: DevelopmentResult[];
  finalRuns: number;
  finalResults: { taskId: string; baseline: Measurement; proposed: Measurement }[];
}

interface DevelopmentSummary {
  sequence: number;
  total: number;
  measured: number;
  passed: number;
  passRate: number;
  mean: number | null;
}

interface ArmSummary
  extends Pick<
    ArmReport,
    | 'arm'
    | 'status'
    | 'searchRestarts'
    | 'searchRestarted'
    | 'budgetSpent'
    | 'elapsedMs'
    | 'editTelemetry'
    | 'finalRuns'
  > {
  verdict: string | null;
  development: {
    baseline: DevelopmentSummary;
    selected: DevelopmentSummary | null;
    candidates: DevelopmentSummary[];
  };
  final: {
    tasks: {
      taskId: string;
      baselinePassed: boolean;
      proposedPassed: boolean;
      baselineSpeedup: number | null;
      proposedSpeedup: number | null;
      ratio: number | null;
      delta: number | null;
    }[];
    total: number;
    baselinePassed: number;
    proposedPassed: number;
    baselinePassRate: number | null;
    proposedPassRate: number | null;
    paired: number;
    geomMeanRatio: number | null;
    worstTaskDelta: number | null;
  };
}

export function summarizeExp2(armReports: readonly ArmReport[]): { arms: ArmSummary[] };

export interface ReplicateAggregate {
  arm: StudyHost['arm'];
  replicates: number;
  nominatedCount: number;
  nominationRate: number;
  acceptedCount: number;
  acceptRate: number;
  selectedSequences: (number | null)[];
  totalBudgetSpent: Budget;
  totalElapsedMs: number;
  editTelemetry: Pick<
    StudyReport['editTelemetry'],
    'total' | 'strictAllowed' | 'falsePositives' | 'falsePositiveRate'
  >;
  final: Omit<ArmSummary['final'], 'tasks' | 'total'> & { totalTasks: number; netPassGain: number };
}

export function summarizeReplicates(
  replicateSummaries: readonly { arms: readonly ArmSummary[] }[],
): ReplicateAggregate[];
