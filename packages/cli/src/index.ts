import { localGraphEnv } from './graph-env.js';
import type { ValidationPlan } from './improvement/validation.js';
import type { ExplorationSubmitter } from './web/launch.js';

export { executeCli } from './entry.js';
export type { ForkRequest } from './exploration.js';
export { type CompilerValidation, compilerValidation } from './improvement/compiler.js';
export { type LocalTrial, prepareLocalTrials } from './improvement/local.js';
export type { PreparedTrial, ValidationPlan } from './improvement/validation.js';
export type { ExplorationSubmitter } from './web/launch.js';
export { withCliArchive } from './workflow-host.js';
export { type ArchivedRun, withRunArchive } from './workspace.js';

/** Start a dedicated local workbench process. Like the CLI, disable ambient graph tracing. */
export async function serveWorkbench(
  args: readonly string[],
  submitter?: ExplorationSubmitter,
  plans: readonly ValidationPlan[] = [],
) {
  Object.assign(process.env, localGraphEnv);
  const { serveInspector } = await import('./web/inspector.js');
  return serveInspector(args, submitter, plans);
}
