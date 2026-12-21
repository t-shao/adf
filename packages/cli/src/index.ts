import type { ExplorationSubmitter } from './web/launch.js';

export { executeCli } from './entry.js';
export type { ForkRequest } from './exploration.js';
export type { ExplorationSubmitter } from './web/launch.js';

/** Start the local workbench with an optional owner-supplied submission function. */
export async function serveWorkbench(args: readonly string[], submitter?: ExplorationSubmitter) {
  const { serveInspector } = await import('./web/inspector.js');
  return serveInspector(args, submitter);
}
