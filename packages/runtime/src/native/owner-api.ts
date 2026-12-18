/** Narrow in-process API for the local owner; not registered in remote RPC. */

export { Compiler } from '../compiler.js';
export { PluginRegistry } from '../plugins/registry.js';
export { deploymentOf, loadHostPolicy } from '../policy.js';
export { BlobStore } from '../storage/blob-store.js';
export { FileLock } from '../storage/owner-lock.js';
export { createBugTriageGraph } from './bug-triage.js';
export { cancelNativeProcessGroup } from './cancellation.js';
export { type CompilerOptSpec, createCompilerOptGraph } from './compiler-opt.js';
export { withNativeOtel } from './otel.js';
export { NativeReceipts } from './receipts.js';
export { NativeExecutionDeclined } from './review.js';
export { NativeSupervisedShell } from './supervised-shell.js';
export { linkNativeRun } from './trace-run.js';
export { traceNative, traceNativeApproval, traceNativeDevelopment } from './tracing.js';
export {
  bugTriageWorkerOperations,
  compilerOptWorkerOperations,
  type NativeWorkerPort,
} from './worker-operations.js';
