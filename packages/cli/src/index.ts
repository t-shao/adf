import { localGraphEnv } from './graph-env.js';
import type { ValidationPlan } from './improvement/validation.js';
import type { WorkbenchOptions } from './web/inspector.js';
import type { ExplorationSubmitter } from './web/launch.js';

export { executeCli } from './entry.js';
export type { ForkRequest } from './exploration.js';
export { type CompilerValidation, compilerValidation } from './improvement/compiler.js';
export { type LocalTrial, prepareLocalTrials } from './improvement/local.js';
export { prepareShadowReplay, type ShadowHost, type ShadowWindow } from './improvement/shadow.js';
export type { PreparedTrial, ValidationPlan } from './improvement/validation.js';
export type { WorkflowHistory } from './web/history.js';
export type { WorkbenchOptions } from './web/inspector.js';
export type { ExplorationSubmitter } from './web/launch.js';
export type { WorkflowPreviewSource } from './web/workflows.js';
export { withCliArchive } from './workflow-host.js';
export { type ArchivedRun, withRunArchive } from './workspace.js';

/** Start a dedicated local workbench process. Like the CLI, disable ambient graph tracing. */
export async function serveWorkbench(
  args: readonly string[],
  host?: WorkbenchOptions | ExplorationSubmitter,
  plans: readonly ValidationPlan[] = [],
) {
  Object.assign(process.env, localGraphEnv);
  const { serveInspector } = await import('./web/inspector.js');
  // Keep the original positional submitter and validation plans valid.
  const options =
    typeof host === 'function' || host === undefined ? { submitter: host, plans } : host;
  return serveInspector(args, options);
}

export type { RatioMetric } from './analysis/paired.js';
export type { TrendSeries } from './analysis/trend.js';
export type { TemplateAssets } from './templates/assets.js';
export { commandNode, copyNode, generatorNode } from './templates/workflow.js';
export type {
  RegisteredWorkflow,
  WorkflowCompletion,
  WorkflowEvidence,
  WorkflowFeedback,
  WorkflowInput,
  WorkflowOperations,
  WorkflowOutput,
  WorkflowResources,
  WorkflowReview,
} from './workflows/registration.js';
