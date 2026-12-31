import type {
  FrozenHoldout,
  Holdout,
  HoldoutPair,
  ProjectMemory,
  Revision,
  RsiTarget,
  RuleGate,
} from '../../packages/runtime/dist/host/index.js';
import type { AsiFeedback, SearchCallbacks, SearchConfig } from './bridge.mjs';
import type { summarizeEditTelemetry } from './metrics.mjs';
import type { Budget, SplitOptions, StudyLedger } from './study.mjs';

export interface Trial {
  proposalId: string;
  test: FrozenHoldout;
  baseline: Revision;
  proposed: Revision;
}
export interface StudyHost {
  arm: 'B0' | 'B1' | 'B1-GEPA' | 'B2' | 'B3';
  project: ProjectMemory;
  ledger: StudyLedger;
  target: RsiTarget;
  topics: readonly string[];
  baselinePrompt: string;
  splitOptions?: SplitOptions;
  holdouts: readonly (Holdout | Holdout<RuleGate>)[];
  claim: { summary: string; mechanism: string; prediction: string; guard: string };
  evaluate(
    prompt: string,
    taskId: string,
    attemptSlot: number,
  ): Promise<Omit<AsiFeedback, 'attemptSlot'>>;
  reflect?(modelInput: unknown): Promise<string>;
  searchDriver?(
    config: SearchConfig,
    callbacks: SearchCallbacks,
  ): Promise<void | { gepaBest?: { prompt: string } }>;
  python?: string;
  mode?: SearchConfig['mode'];
  reflectionMinibatchSize?: number;
  useMerge?: boolean;
  maxMetricCalls?: number;
  run(trial: Trial): Promise<HoldoutPair>;
  recover?(trial: Trial): Promise<HoldoutPair | undefined>;
}

export type StudyReport = {
  arm: StudyHost['arm'];
  searchRestarts: number;
  searchRestarted: boolean;
  budgetSpent: Budget;
  editTelemetry: ReturnType<typeof summarizeEditTelemetry> & {
    entries: ReturnType<StudyLedger['telemetry']>;
  };
} & (
  | { verdict: 'no_candidate' }
  | {
      verdict: 'reject' | 'requires_owner_review';
      proposalId: string;
      reviewId: string;
      sequence: number;
      mean: number;
    }
);
export function runRsiOptimizerStudy(host: StudyHost): Promise<StudyReport>;
export function nominate(
  ledger: StudyLedger,
  development: readonly { taskDigest: string }[],
  baselinePrompt?: string,
): { prompt: string; sequence: number; mean: number; evidence: string[] } | undefined;
