import type { ArtifactRef, ExecStepNode } from '@adf/kernel';
import type {
  advanceGraph,
  BlobStore,
  RunArchive,
  SucceededWorkerStep,
  WorkflowWorker,
} from '@adf/runtime/host';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import type { RatioMetric } from '../analysis/paired.js';
import type { TrendSeries } from '../analysis/trend.js';
import type { WorkflowBindings } from '../analysis/workflow-bindings.js';
import type { Compiled } from '../analysis/workflow-map.js';
import type { TemplateAssets } from '../templates/assets.js';
import type { Config } from '../templates/validation.js';

export interface WorkflowInput {
  readonly runId: string;
  readonly source: ArtifactRef;
  readonly maxIterations: number;
  readonly parameters: Readonly<Config>;
}

export interface WorkflowReview {
  title: string;
  detail: string;
  artifact?: WorkflowOutput;
}

/** Scoped evidence for custom verifiers. The archive can resolve only this run's attempts. */
export interface WorkflowEvidence extends WorkflowInput {
  /** Pinned file bytes when source identifies a reference descriptor. */
  readonly sourceContentDigest?: string;
  readonly manifestDigest: string;
  readonly archive: RunArchive;
  readonly nodes: RegisteredSteps['nodes'];
  readonly read: BlobStore['read'];
}

export interface WorkflowResources extends WorkflowEvidence {
  readonly putBytes: BlobStore['putBytes'];
  readonly recordIdentity: WorkflowWorker['recordIdentity'];
}

/** A graph can select a bound role, never a runner, executable, policy or storage directory. */
export interface WorkflowOperations {
  execute(step: {
    role: string;
    key: string;
    inputs: Readonly<Record<string, ArtifactRef>>;
  }): Promise<SucceededWorkerStep>;
  /** Available in a node, never during a preview. */
  resources(): WorkflowResources;
  confirm(request: WorkflowReview): boolean;
}

export interface WorkflowOutput {
  role: string;
  key: string;
  port: string;
  name?: string;
  kind?: 'result' | 'report' | 'candidate';
}

/** Optional owner-authored development note. The host resolves both receipts itself. */
export interface WorkflowFeedback {
  candidate: Pick<WorkflowOutput, 'role' | 'key' | 'port'>;
  /** Upstream Memory role and its exact committed attempt ID. */
  recipient?: string;
  recipientAttempt?: string;
  verification: Pick<WorkflowOutput, 'role' | 'key'>;
  summary: string;
  fact: string;
  /** Exact earlier wording for matching an already committed event on replay only. */
  previousFact?: string;
}

type TerminalFeedback = WorkflowFeedback | readonly WorkflowFeedback[];

export type WorkflowCompletion =
  | { status: 'aborted'; feedback?: never }
  | { status: 'completed' | 'rejected' | 'no_valid_candidate'; feedback?: TerminalFeedback }
  | {
      status: 'verified';
      feedback?: TerminalFeedback;
      outputs: readonly WorkflowOutput[];
      score?: number;
      metrics?: Readonly<Record<string, number>>;
      /** Verified per-sample readings. Only aggregate comparisons leave the host. */
      ratioMetric?: RatioMetric;
    };

type Runnable = Parameters<typeof advanceGraph<Config>>[0] & Compiled;
type Workers = Readonly<Record<string, ExecStepNode>>;

/** Trusted code in the owner's entry point. Only the data returned by bind is persisted.
 * The same StateGraph factory is used for preview, execution and inspection. */
export interface RegisteredWorkflow {
  readonly id: string;
  readonly revision: string;
  readonly title?: string;
  readonly publicRoutes?: readonly string[];
  readonly nodeLabels?: Readonly<Record<string, string>>;
  readonly objective?:
    | WorkflowBindings['objective']
    | ((parameters: Readonly<Config>) => WorkflowBindings['objective'] | undefined);
  bind?(parameters: Readonly<Config>, assets: TemplateAssets): Workers;
  /** Optional narrower comparison scope. Include every evaluator role and non-worker condition. */
  evaluation?(
    parameters: Readonly<Config>,
    nodes: Workers,
  ): {
    roles: readonly string[];
    conditions: Readonly<Config>;
    /** Override the command verifier's default 'candidate' input, per bound role. */
    candidateInputs?: Readonly<Record<string, string>>;
  };
  graph(operations: WorkflowOperations): {
    compile(options: { checkpointer?: BaseCheckpointSaver }): Runnable;
  };
  initial?(input: WorkflowInput & Pick<WorkflowEvidence, 'nodes'>): Config | Promise<Config>;
  review?(value: unknown, values: Readonly<Config>, evidence: WorkflowEvidence): WorkflowReview;
  complete(values: Readonly<Config>, evidence: WorkflowEvidence): WorkflowCompletion;
  /** Return a selection only at the checkpoint that commits the round. */
  evidence?(values: Readonly<Config>, evidence: WorkflowEvidence): WorkflowRound | undefined;
  trend?(values: Readonly<Config>): TrendSeries | undefined;
}

/** JSON-only part of a registered workflow. No function or package locator in the manifest. */
export interface RegisteredSteps {
  kind: 'registered';
  id: string;
  revision: string;
  parameters: Config;
  nodes: Workers;
  executables?: Readonly<Record<string, string>>;
  /** Registered evaluator role to interpreter selected by the pinned EvalSpec. */
  verifiers?: Readonly<Record<string, string>>;
  evaluation?: ReturnType<NonNullable<RegisteredWorkflow['evaluation']>>;
  objective?: NonNullable<WorkflowBindings['objective']>;
}

export interface WorkflowRound {
  round: number;
  candidate: WorkflowOutput;
  verification?: WorkflowFeedback['verification'];
  baseline?: WorkflowOutput;
  attachment?: WorkflowOutput;
  strategy?: WorkflowOutput;
  selected?: boolean;
}

export function workflowId(steps: RegisteredSteps) {
  return steps.id;
}

function unavailable(): never {
  throw new Error('Workflow operations require a running graph');
}

export const previewOperations: WorkflowOperations = Object.freeze({
  execute: unavailable,
  resources: unavailable,
  confirm: unavailable,
});
