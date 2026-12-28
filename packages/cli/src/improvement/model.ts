/** JSON projections only. No database handles, host services or execution identities. */
import type {
  AttemptContext,
  FeedbackDocument,
  MemoryRecord,
  MemorySelection,
  RsiProposal,
  RsiReview,
  StrategyEvidence,
} from '@adf/runtime/host';
import type { ReportLink } from '../analysis/run.js';

export interface Scope extends MemorySelection {
  sources?: readonly string[];
  id: string;
  profile: string;
  title: string;
  external: boolean;
}

export interface Origin {
  origin?: string;
  reportDigest: string;
  evidence?: ReportLink;
}

export interface LearningQuery {
  scope?: string;
  run?: string;
  offset?: number;
}

export interface FeedbackChange {
  scope: string;
  id: string;
  action: 'correct' | 'retract';
  text: string;
}

export interface Approval {
  scope: string;
  action: 'publish' | 'revoke' | 'rollback';
  id: string;
  reason: string;
  blockStable?: string;
}

export interface Reference extends Origin {
  summary: string;
  recordId?: string;
}

export interface Appearance {
  run: string;
  entry: string;
  reads: number;
  partial: boolean;
}

export interface Insight {
  crossInput?: true | undefined;
  key: string;
  text: string;
  uncertainty: MemoryRecord['uncertainty'] | undefined;
  sources: Reference[];
  appearances: Appearance[];
}

interface RecordView extends Origin, Pick<FeedbackDocument, 'kind' | 'fact' | 'summary'> {
  id: string;
  previous?: string;
  context?: AttemptContext | undefined;
  materialPorts?: string[] | null | undefined;
  strategies?: readonly string[];
  measurement?: StrategyEvidence['measurement'];
  state: 'local' | 'completed' | 'pending' | 'queued' | 'submitted' | 'unknown';
  pending: boolean;
}

interface HistoryEntry {
  id: string;
  kind: 'correction' | 'fact' | 'suggestion';
  crossInput?: true | undefined;
  summary: string;
  excerpt: string;
  context?: AttemptContext | undefined;
  text: string;
  suggestion?: Pick<MemoryRecord, 'text' | 'uncertainty'> | undefined;
  uncertainty?: MemoryRecord['uncertainty'] | undefined;
  sources: Reference[];
  materials: { id: string; port: string; text: string; counterexample?: string; reads: number }[];
  reads: number;
  readRounds: number[];
  firstRead: number;
}

interface Options {
  options: Scope[];
  unavailable: number;
}

export type Learning = (Options & { missing: boolean }) | LearningPage;
export interface LearningPage extends Options {
  scope: Scope;
  offset: number;
  pageSize: number;
  total: number;
  records: RecordView[];
  history?:
    | {
        run: string;
        readsByRole?: Record<string, number> | undefined;
        partial: boolean;
        entries: HistoryEntry[];
      }
    | undefined;
  recent?:
    | {
        runs: number;
        incomplete: boolean;
        uses: Record<string, Appearance[]>;
        insights: Insight[];
      }
    | undefined;
  releases?: Releases | undefined;
}

interface Proposal {
  summary: string;
  kind: string;
  basis: RsiProposal['basis'];
}

export interface Releases {
  versions: {
    id: string;
    kind: 'publish' | 'rollback';
    revision: number;
    at: number;
    proposal: string | null;
    reason: string;
    summary?: string | undefined;
    revoked?: { at: number; reason: string } | undefined;
  }[];
  candidates: (Proposal &
    ({ reason: string } | { id: string; running: boolean; documents: number; resume: boolean }))[];
  proposals: (Proposal & {
    id: string;
    at: number;
    documents: number;
    tests: number;
    progress?: { received: number; claimed: number };
    published: boolean;
    stale: boolean;
    review?:
      | {
          id: string;
          passed: number;
          impact?: RsiReview['impact'];
          joint: boolean;
          accepted: boolean;
          reasons: string[];
        }
      | undefined;
  })[];
}

interface Measure {
  metric: string;
  unit?: string | undefined;
}

export interface AssetDetails {
  hypothesis?: Omit<NonNullable<RsiProposal['hypothesis']>, 'evidence'>;
  editBytes?: number;
  before: string;
  after: string;
  kind: 'prompt' | 'skill';
  asset: string;
  impact?: RsiReview['impact'];
  evidence: (Origin & { summary: string; retired: boolean; kind: FeedbackDocument['kind'] })[];
  total: number;
  gates: (
    | { rule: string | null }
    | (Measure & {
        limits?: (Measure & { direction: 'at_least' | 'at_most'; value: number })[] | undefined;
        direction: 'maximize' | 'minimize';
        minImprovement: number;
      })
  )[];
}
