import type { Facts, SavedView } from '../analysis/model.js';
/** JSON boundary. Browser modules import only these types, never host runtime objects. */
import type { ForkMode, ForkRequest } from '../exploration.js';
import type { History, Stage } from '../workflow-inspection.js';

export type { History, Stage, StepEvidence } from '../workflow-inspection.js';
export type RoundEvidence = NonNullable<History['rounds']>[number];
export type Workflow = 'bug-triage' | 'compiler-opt';
export type Action = 'run' | 'decide' | 'cancel' | 'resume';
export type Grants = Readonly<
  Record<Action, boolean> & {
    views?: boolean;
    guidance?: boolean;
    explore?: boolean;
    memory?: boolean;
    feedback?: boolean;
    rsi?: boolean;
    validate?: boolean;
    publish?: boolean;
  }
>;

export interface Preset {
  name: string;
  title: string;
  description: string;
  workflow?: Workflow;
  limit?: number;
  revision?: string;
  agent?: boolean;
  input?: 'file' | 'embedded';
  memory?: boolean;
  pinned?: boolean;
  issue?: 'configuration' | 'runner';
}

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

export interface Dashboard {
  single: boolean;
  access: 'read' | 'busy' | 'write';
  grants: Grants;
  presets: Preset[];
  runs: RunSummary[];
  views?: SavedView[];
}

export interface AgentPreview {
  step: string;
  runner: { id: string; version: number };
  permissions: string;
  model: string;
  inputs: string[];
  prompt: string;
  skills?: string[];
  memories: string[];
  guidance?: string[];
}
export type Review =
  | { approval: string; agent: AgentPreview }
  | { approval: string; diagnosis: string };

export interface Experience {
  partial: boolean;
  roles: {
    role: string;
    entries: number;
    suggestions: number;
    corrections: number;
    retrieval: 'local' | 'provider' | 'fallback';
    reads?: number;
    refused?: number;
    feedback?: number;
    queried?: number;
    sessions?: number;
    uncertain?: number;
    listed?: number;
    selection?: {
      returned: number;
      ranked: number;
      invalid: number;
      unverified: number;
      overBudget: number;
      duplicate: number;
    };
  }[];
}

export interface Output {
  kind: 'candidate' | 'report' | 'result';
  digest: string;
}

export interface Guidance {
  closed: boolean;
  roles: readonly string[];
  messages: {
    id: string;
    role: string;
    text?: string;
    call?: number;
    created: string;
    state: 'pending' | 'reserved' | 'entered' | 'uncertain' | 'undelivered';
  }[];
}

export type Exploration = Pick<ForkRequest, 'mode' | 'round' | 'budget' | 'guidance'> & {
  key: string;
};
export interface RunDetail extends RunSummary {
  explore?: { modes: readonly ForkMode[]; maxRounds: number };
  guidance?: Guidance;
  outputs: Output[];
  review?: Review;
  canCancel: boolean;
  canResume: boolean;
  memory?: Experience;
  releases?: Record<string, string>;
  history?: History;
  executions?: { truncated: boolean; entries: string[] };
}

export interface Comparison {
  left: RunSummary;
  right: RunSummary;
  same: {
    source: boolean;
    evaluator: boolean;
    definition: boolean;
    memory: boolean | null;
    releases: boolean | null;
  };
  delta?: number;
}
