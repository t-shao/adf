import type { ValidationPlan } from './improvement/validation.js';

import type { ExplorationSubmitter } from './web/launch.js';

export { executeCli } from './entry.js';
export type { ForkRequest } from './exploration.js';
export { type CompilerValidation, compilerValidation } from './improvement/compiler.js';
export type { PreparedTrial, ValidationPlan } from './improvement/validation.js';
export type { ExplorationSubmitter } from './web/launch.js';

/** Start the local workbench with optional trusted submission and validation adapters. */
export async function serveWorkbench(
  args: readonly string[],
  submitter?: ExplorationSubmitter,
  plans: readonly ValidationPlan[] = [],
) {
  const { serveInspector } = await import('./web/inspector.js');
  return serveInspector(args, submitter, plans);
}
