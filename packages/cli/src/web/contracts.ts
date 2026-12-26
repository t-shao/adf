import type { SavedView } from '../analysis/model.js';
import type { History, RunSummary } from '../analysis/run.js';
import type { TrendSeries } from '../analysis/trend.js';
import type { WorkflowBindings } from '../analysis/workflow-bindings.js';
import type { WorkflowDefinition, WorkflowMap } from '../analysis/workflow-map.js';
/** JSON boundary. Browser modules import only these types, never host runtime objects. */
import type { ForkMode, ForkRequest } from '../exploration.js';

export type { History, Stage, StepEvidence } from '../analysis/run.js';
export type RoundEvidence = NonNullable<History['rounds']>[number];
export type { Phase, RunSummary } from '../analysis/run.js';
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

export interface WorkflowPreview {
  id: string;
  title?: string;
  definition?: WorkflowDefinition;
}

export interface Preset {
  name: string;
  title: string;
  description: string;
  workflow?: string;
  limit?: number;
  revision?: string;
  agent?: boolean;
  input?: 'file' | 'embedded';
  memory?: boolean;
  pinned?: boolean;
  bindings?: WorkflowBindings;
  issue?: 'configuration' | 'runner';
}

export interface Dashboard {
  single: boolean;
  access: 'read' | 'busy' | 'write';
  grants: Grants;
  presets: Preset[];
  runs: RunSummary[];
  views?: SavedView[];
}

/** Only negotiated dashboard reads use indices into the exact previous list.
 * null preserves the entire list. Settings and grants always come from the new response. */
export type DashboardUpdate = Omit<Dashboard, 'runs'> & {
  runs: (RunSummary | number)[] | null;
};

export interface AgentPreview {
  archiveSession?: true;
  trajectory?: 'development';
  browserLogin?: true;
  loginProfile?: string;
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
  | { approval: string; request: { title: string; detail: string } }
  | { approval: string; diagnosis: string };

export interface Experience {
  partial: boolean;
  roles: {
    role: string;
    entries: number;
    suggestions: number;
    corrections: number;
    retrieval: 'local' | 'provider' | 'fallback';
    inherited?: true;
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
  name?: string;
  kind: 'candidate' | 'report' | 'result';
  digest: string;
}

export interface Guidance {
  finalCall?: true;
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
  flow?: WorkflowMap;
  trend?: TrendSeries;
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
    source: boolean | null;
    evaluator: boolean | null;
    cohort?: boolean | null;
    definition: boolean;
    memory: boolean | null;
    releases: boolean | null;
  };
  delta?: number;
  unmatched?: true;
  /** Matched observations, separate from the delta of delivered scores. */
  paired?: {
    label: string;
    ratio: number;
    better: number;
    tied: number;
    worse: number;
  };
  trends?: [TrendSeries, TrendSeries];
}

export type { Analysis } from '../analysis/ability.js';
export type {
  Appearance,
  Approval,
  AssetDetails,
  FeedbackChange,
  Insight,
  Learning,
  LearningPage,
  LearningQuery,
  Releases,
} from '../improvement/model.js';
