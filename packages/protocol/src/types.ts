import type { EvalGateSpec, EvalGateVerdict } from '@adf/experiment';
import type {
  ArtifactRef,
  Attempt,
  CompiledEnvelope,
  GateState,
  GraphPathStep,
  InitRunInput,
  KernelEvent,
  RunFactsProjection,
  TrajectoryProjection,
  WaitingReason,
  WorkflowBundle,
} from '@adf/kernel';

export const PROTOCOL_VERSION = 'adf.rpc/v1';
export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MIN_FRAME_BYTES = 512;
export type RpcId = string | number | null;
export interface RpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: RpcId;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}
export interface RpcErrorData {
  readonly code: string;
  readonly kernelCode?: string;
  readonly diagnostics?: readonly unknown[];
}
export interface RpcError {
  readonly code: number;
  readonly message: string;
  readonly data: RpcErrorData;
}
export interface RpcSuccessResponse<Result = unknown> {
  readonly jsonrpc: '2.0';
  readonly id: RpcId;
  readonly result: Result;
}
export interface RpcErrorResponse {
  readonly jsonrpc: '2.0';
  readonly id: RpcId;
  readonly error: RpcError;
}
export type RpcResponse<Result = unknown> = RpcSuccessResponse<Result> | RpcErrorResponse;
export type RpcNotification = Omit<RpcRequest, 'id'>;

export const WORKFLOW_VERSION = 'adf.workflow/v1';

export interface Capabilities {
  readonly workflow?: typeof WORKFLOW_VERSION;
  readonly tasks?: 'adf.task/v1';
  readonly cancellation?: 'adf.cancellation/v1';
  readonly guidance?: 'adf.guidance/v1';
  readonly rounds?: 'adf.rounds/v1';
  readonly exploration?: 'adf.exploration/v1';
  readonly views?: 'adf.view/v1';
  readonly analysis?: 'adf.analysis/v1';
  readonly blobStaging: boolean;
  readonly preview: boolean;
  readonly durableExecution: boolean;
  readonly controlledCompare: boolean;
  readonly productionFork: boolean;
}
export interface InitializeParams {
  readonly protocolVersion: string;
  readonly clientInfo: {
    readonly name: string;
    readonly version: string;
    readonly language: string;
  };
  readonly maxFrameBytes?: number;
}
export interface InitializeResult {
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly driverVersion: string;
  readonly dataDir: string;
  readonly maxFrameBytes: number;
  readonly capabilities: Capabilities;
  /** Owner-selected host policy; omitted for standard deployments. */
  readonly deployment?: 'trusted-only' | 'unisolated';
}
export type BlobPutParams = (
  | { readonly sourcePath: string; readonly contentBase64?: never }
  | { readonly contentBase64: string; readonly sourcePath?: never }
) & { readonly expectedDigest?: string };
export interface BlobPutResult {
  readonly digest: string;
  readonly byteLength: number;
}
export interface BlobGetParams {
  readonly digest: string;
  readonly inlineBase64?: boolean;
}
export type BlobGetResult = BlobPutResult &
  ({ readonly stagedPath: string } | { readonly contentBase64: string });
export interface MutationParams {
  readonly idempotencyKey: string;
}
export type RunParams = InitRunInput & MutationParams & { readonly experimentSpecDigest?: string };
export interface ForkParams extends MutationParams {
  readonly newRunId: string;
  readonly sourceRunId: string;
  readonly checkpointId: string;
  readonly draftBundle: WorkflowBundle;
  readonly proposalId?: string;
  readonly experimentSpecDigest?: string;
  readonly runMode?: 'debug' | 'production';
}
export interface MutationResult {
  readonly accepted: true;
  readonly runId: string;
  readonly headEventSeq: number;
  readonly status: RunFactsProjection['status'];
  readonly waitingReasons: readonly WaitingReason[];
}
export interface RunSummary {
  readonly runId: string;
  readonly status: RunFactsProjection['status'];
  readonly runMode: 'production' | 'debug';
  readonly headEventSeq: number;
}
export interface InspectParams {
  readonly runId?: string;
}
export interface InspectRunResult {
  readonly run: RunSummary;
  readonly experimentSpecDigest?: string;
  readonly factsSummary: Readonly<Record<string, unknown>>;
  readonly frames: RunFactsProjection['frames'];
  readonly openGates: readonly GateState[];
  readonly trajectory: TrajectoryProjection;
  readonly checkpoints: RunFactsProjection['checkpoints'];
  readonly waitingReasons: readonly WaitingReason[];
  readonly outputs?: Readonly<Record<string, ArtifactRef>>;
  readonly executionsSummary: readonly unknown[];
  readonly headEventSeq: number;
}
export interface OversizedCasSpill {
  readonly oversized: true;
  readonly eventSeq?: number;
  readonly kind?: string;
  readonly blobDigest: string;
  readonly byteLength: number;
}
export type InspectResult =
  | InspectRunResult
  | { readonly runs: readonly RunSummary[] }
  | OversizedCasSpill;
export interface EventsParams {
  readonly runId: string;
  readonly afterEventSeq: number;
  readonly limit?: number;
  readonly maxBytes?: number;
}
export interface EventsResult {
  readonly events: readonly (KernelEvent | OversizedCasSpill)[];
  readonly nextCursor: number;
  readonly headEventSeq: number;
  readonly hasMore: boolean;
}
export type PreviewParams =
  | { readonly mode: 'recorded'; readonly runId: string; readonly attemptId: string }
  | { readonly mode: 'activation'; readonly runId: string; readonly targetActivationId: string }
  | {
      readonly mode: 'draft';
      readonly sourceRunId: string;
      readonly checkpointId: string;
      readonly draftBundle: WorkflowBundle;
      readonly simulateSubmit?: boolean;
      readonly targetNodeId?: string;
      readonly targetGraphPath?: readonly GraphPathStep[];
    };
export interface EnvelopeDiffDto {
  readonly entries: readonly {
    readonly field: keyof CompiledEnvelope;
    readonly left?: unknown;
    readonly right?: unknown;
  }[];
}
export interface DryRunExplanationDto {
  readonly summary: string;
  readonly steps: readonly string[];
  readonly lateBoundNotes: readonly string[];
}
export type PreviewResult =
  | OversizedCasSpill
  | {
      readonly status: 'compiled';
      readonly envelope: CompiledEnvelope;
      readonly envelopeDigest: string;
      readonly diff?: EnvelopeDiffDto;
      readonly dryRun?: DryRunExplanationDto;
    }
  | { readonly status: 'no_recorded_envelope'; readonly attemptStatus: Attempt['status'] }
  | { readonly status: 'pending_bindings'; readonly pendingBindings: readonly string[] }
  | { readonly status: 'not_exec' | 'not_awaiting_submit'; readonly message: string };
export interface CompareParams {
  readonly experimentSpecDigest: string;
  readonly baselineRunId: string;
  readonly proposedRunId: string;
  readonly evalGateSpec?: EvalGateSpec;
}
export interface CompareResult {
  readonly comparable: boolean;
  readonly reasons: readonly string[];
  readonly controlEvidence: Readonly<Record<string, unknown>>;
  readonly baselineSelection?: unknown;
  readonly proposedSelection?: unknown;
  readonly verdict?: EvalGateVerdict;
}
export interface FlowParams extends MutationParams {
  readonly runId: string;
  readonly actorId: string;
  readonly reason?: string;
}
export interface SubmitParams extends FlowParams {
  readonly targetActivationId: string;
  readonly expectedEnvelopeDigest?: string;
}
export interface RetryStepParams extends FlowParams {
  readonly targetActivationId: string;
  readonly failedAttemptId: string;
}
export interface DecideGateParams extends FlowParams {
  readonly decisionId: string;
  readonly gateInstanceId: string;
  readonly bindingDigest: string;
  readonly outcome: 'pass' | 'reject';
  readonly feedbackRef?: ArtifactRef;
}
export interface AbortIterationParams extends FlowParams {
  readonly expectedIterationFrameId: string;
  readonly feedbackRef?: ArtifactRef;
}
export type CancelParams = FlowParams;
export interface RecheckRecoveryParams extends FlowParams {
  readonly attemptId: string;
}
export type RunResult = MutationResult | OversizedCasSpill;
export type ForkResult = MutationResult | OversizedCasSpill;
export type SubmitResult = MutationResult | OversizedCasSpill;
export type RetryStepResult = MutationResult | OversizedCasSpill;
export type DecideGateResult = MutationResult | OversizedCasSpill;
export type AbortIterationResult = MutationResult | OversizedCasSpill;
export type CancelResult = MutationResult | OversizedCasSpill;
export type RecheckRecoveryResult = MutationResult | OversizedCasSpill;

export interface RpcMethods {
  initialize: [InitializeParams, InitializeResult];
  'blob.put': [BlobPutParams, BlobPutResult | OversizedCasSpill];
  'blob.get': [BlobGetParams, BlobGetResult | OversizedCasSpill];
  run: [RunParams, RunResult];
  fork: [ForkParams, ForkResult];
  inspect: [InspectParams, InspectResult];
  events: [EventsParams, EventsResult | OversizedCasSpill];
  preview: [PreviewParams, PreviewResult];
  compare: [CompareParams, CompareResult | OversizedCasSpill];
  submit: [SubmitParams, SubmitResult];
  retry_step: [RetryStepParams, RetryStepResult];
  decide_gate: [DecideGateParams, DecideGateResult];
  abort_iteration: [AbortIterationParams, AbortIterationResult];
  cancel: [CancelParams, CancelResult];
  recheck_recovery: [RecheckRecoveryParams, RecheckRecoveryResult];
}

export type RpcMethod = keyof RpcMethods;
export type MethodRequest<Method extends RpcMethod> = {
  readonly jsonrpc: '2.0';
  readonly id: RpcId;
  readonly method: Method;
  readonly params: RpcMethods[Method][0];
};
export type MethodResponse<Method extends RpcMethod> = RpcResponse<RpcMethods[Method][1]>;
