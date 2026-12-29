import type { ForkRequest } from '../exploration.js';

/** External submitters can queue the same immutable request for workflow.fork.
 * Return started only after the new binding is visible in this workspace. */
export type ExplorationSubmitter = (request: ForkRequest) => Promise<'queued' | 'started'>;
