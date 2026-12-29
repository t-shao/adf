import { localGraphEnv } from './graph-env.js';
import type { ValidationPlan } from './improvement/validation.js';
import type { WorkbenchOptions } from './web/inspector.js';
import type { ExplorationSubmitter } from './web/launch.js';

export { executeCli } from './entry.js';
export { type ForkRequest, forkRequest } from './exploration.js';
export { type LocalTrial, prepareLocalTrials } from './improvement/local.js';
export type { PreparedTrial, ValidationPlan } from './improvement/validation.js';
export { candidateRequest } from './improvement/validation.js';
export { inputIdentity } from './task-request.js';
export { registeredScope } from './templates/registry.js';
export { choice, finiteNumber, object, string, strings } from './templates/validation.js';
export type { WorkflowHistory } from './web/history.js';
export type { WorkbenchOptions } from './web/inspector.js';
export type { ExplorationSubmitter } from './web/launch.js';
export type { WorkflowPreviewSource } from './web/workflows.js';
export { readWorkflow, taskDefinition } from './workflow-definition.js';
export { withCliArchive } from './workflow-host.js';
export { WorkflowRegistry } from './workflows/registry.js';
export {
  type ArchivedRun,
  ownerProfiles,
  profileFiles,
  Workspace,
  withRunArchive,
} from './workspace.js';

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
export { TemplateAssets } from './templates/assets.js';
export {
  commandNode,
  copyNode,
  file,
  generatorNode,
  report,
  requiredFile,
} from './templates/workflow.js';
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
  WorkflowRound,
} from './workflows/registration.js';
