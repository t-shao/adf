import type { RoundEvidence } from '@adf/runtime/host';
import type { Facts } from './model.js';

export type Phase =
  | 'recorded'
  | 'starting'
  | 'pending'
  | 'waiting_approval'
  | 'publishing'
  | 'interrupted'
  | 'uncertain'
  | 'completed'
  | 'verified'
  | 'target_met'
  | 'budget_exhausted'
  | 'no_valid_candidate'
  | 'rejected'
  | 'aborted'
  | 'cancel_requested'
  | 'cancel_needs_recovery'
  | 'cancelled'
  | 'unavailable';

export interface RunSummary extends Facts {
  phase: Phase;
  /** External evidence has no local execution or delivery state. */
  recording?: {
    state: 'paused' | 'pending' | 'finished' | 'partial' | 'failed';
    note?: string;
  };
  /** Explicit independent restart, never a checkpoint or an artifact parent. */
  rerunOf?: string;
  decisionRecorded?: boolean;
  stage?: Stage;
  activity?: string;
  limit?: number;
}

export interface ReportLink {
  round: number;
  passed: boolean;
  delivered?: true;
  score?: number;
  strategy?: NonNullable<RoundEvidence['strategy']>;
}

export const stages = [
  'reproduce',
  'diagnose',
  'review',
  'fix',
  'verify',
  'prepare',
  'generate',
  'evaluate',
  'select',
  'consume',
] as const;
export type Stage = (typeof stages)[number];

export interface StepEvidence {
  stage: Stage;
  at?: string;
  /** Wall time between adjacent checkpoints, including any wait for a decision. */
  intervalMs?: number;
  round?: number;
  result: 'completed' | 'declined' | 'aborted' | 'failed' | 'passed' | 'approved' | 'invalid';
  reviewed?: boolean;
  score?: number;
  best?: number;
}

export interface History {
  events: StepEvidence[];
  partial: boolean;
  rounds?: RoundEvidence[];
}
