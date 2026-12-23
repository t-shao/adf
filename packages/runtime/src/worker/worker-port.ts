import type {
  ArtifactRef,
  AttemptAttribution,
  Binding,
  CompiledEnvelope,
  ExecStepNode,
} from '@adf/kernel';
import type { PluginExecuteResult } from '@adf/plugin-sdk';

export interface WorkerStep {
  readonly key: string;
  readonly role: string;
  readonly node: ExecStepNode;
  readonly inputs: Readonly<Record<string, ArtifactRef>>;
}

export interface TaskRequest extends WorkerStep {
  readonly runId: string;
  readonly manifestDigest: string;
  /** Required for Agent execution and recovery after owner approval. */
  readonly expectedEnvelopeDigest?: string;
}

export interface SucceededWorkerStep {
  readonly attemptId: string;
  readonly envelopeDigest: string;
  readonly outcome: string;
  readonly exitCode?: number;
  readonly outputs: Readonly<Record<string, ArtifactRef>>;
}

export type Cancellation = 'cancel_requested' | 'cancel_needs_recovery' | 'cancelled';
export type TaskState = 'not_confirmed' | 'needs_recovery' | 'completed' | 'failed' | 'stopped';
export interface RunEvidence {
  readonly cancellation: Cancellation | undefined;
  readonly executions: { truncated: boolean; entries: TaskState[] };
}

export type TaskStatus =
  | { state: 'absent' }
  | {
      state: TaskState;
      attemptId: string;
      envelopeDigest: string;
    };

/** Trusted owner API. Only executeStep may create work. Cancellation fences the entire run. */
export interface WorkerPort {
  previewEnvelopeDigest(request: TaskRequest): string;
  executeStep(request: TaskRequest): Promise<SucceededWorkerStep>;
  queryStep(request: TaskRequest): Promise<TaskStatus>;
  recoverStep(request: TaskRequest): Promise<SucceededWorkerStep>;
  queryRun(runId: string): Promise<RunEvidence>;
  cancelRun(runId: string): Promise<Cancellation>;
}

export type SuccessfulResult = Extract<PluginExecuteResult, { status: 'succeeded' }>;
export interface TaskBinding {
  readonly key: string;
  readonly inputDigest: string;
  readonly manifestDigest: string;
}

export interface BackendTask {
  readonly role?: string;
  readonly nodeDigest?: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly binding: TaskBinding;
  readonly envelope: CompiledEnvelope;
  readonly bindings: readonly Binding[];
  readonly attributions: Readonly<Record<string, AttemptAttribution>>;
}

export type TaskEvidence = {
  readonly bindingDigest: string;
  readonly envelopeDigest: string;
  readonly runner: ExecStepNode['runner'];
} & ({ state: 'completed'; result: SuccessfulResult } | { state: Exclude<TaskState, 'completed'> });

/** Implementations must atomically reserve before submission, validate before durable
 * commit, and reject fenced writes. Reconciliation never creates a reservation. */
export interface ExecutionBackend {
  assertReady(runner: ExecStepNode['runner']): void;
  inspect(runId: string, attemptId: string): Promise<TaskEvidence | undefined>;
  submit(task: BackendTask, validate: (result: SuccessfulResult) => void): Promise<void>;
  reconcile(task: BackendTask, validate: (result: SuccessfulResult) => void): Promise<void>;
  queryRun(runId: string): Promise<RunEvidence>;
  cancelRun(runId: string): Promise<Cancellation>;
}
