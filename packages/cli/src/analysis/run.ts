import type { Stage } from '../workflow-inspection.js';
import type { Facts } from './model.js';

export type Workflow = 'bug-triage' | 'compiler-opt';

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
  id: string;
  title: string;
  profile?: string;
  workflow?: Workflow;
  phase: Phase;
  missingState?: boolean;
  decisionRecorded?: boolean;
  /** Session-scoped hint for suggesting comparable delivered results. */
  comparisonGroup?: string;
  stage?: Stage;
  updated?: string;
  iteration?: number;
  limit?: number;
  score?: number;
  objective?: { metric: string; direction: 'maximize' | 'minimize'; target?: number };
}
