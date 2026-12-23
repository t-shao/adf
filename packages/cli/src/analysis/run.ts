import type { Stage } from '../workflow-inspection.js';
import type { Facts } from './model.js';

export type Phase =
  | 'starting'
  | 'pending'
  | 'waiting_approval'
  | 'publishing'
  | 'interrupted'
  | 'uncertain'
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
  /** Explicit independent restart, never a checkpoint or an artifact parent. */
  rerunOf?: string;
  decisionRecorded?: boolean;
  stage?: Stage;
  limit?: number;
}
