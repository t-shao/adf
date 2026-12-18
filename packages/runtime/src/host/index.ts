/** Narrow in-process API for the local owner; not registered in remote RPC. */

export { Compiler } from '../compiler.js';
export { withWorkflowOtel } from '../observability/otel.js';
export { linkWorkflowRun } from '../observability/trace-run.js';
export { traceApproval, traceDevelopment, traceOperation } from '../observability/tracing.js';
export { PluginRegistry } from '../plugins/registry.js';
export { deploymentOf, loadHostPolicy } from '../policy.js';
export { BlobStore } from '../storage/blob-store.js';
export { FileLock } from '../storage/owner-lock.js';
export { ReceiptStore, TaskBindingConflict } from '../storage/receipt-store.js';
export { createLocalWorker } from '../worker/local-backend.js';
export { TaskWorker } from '../worker/task-worker.js';
export type {
  BackendTask,
  Cancellation,
  ExecutionBackend,
  RunEvidence,
  SucceededWorkerStep,
  SuccessfulResult,
  TaskBinding,
  TaskEvidence,
  TaskRequest,
  TaskState,
  TaskStatus,
  WorkerPort,
} from '../worker/worker-port.js';
export { createBugTriageGraph } from '../workflow/bug-triage.js';
export { type CompilerOptSpec, createCompilerOptGraph } from '../workflow/compiler-opt.js';
export {
  bugTriageWorkerOperations,
  compilerOptWorkerOperations,
  evaluationOperation,
  type WorkflowWorker,
} from '../workflow/worker-operations.js';
export { ExecutionDeclined } from './review.js';
export { admittedAgent, commandRunner, evaluationRunner } from './runner-identities.js';
export {
  admittedRunner,
  createHostCompiler,
  generatorIds,
  generatorOptions,
  type RunnerGrants,
  resolveRunnerRole,
  reviewAgent,
  validateRunnerCredentials,
} from './runner-policy.js';
