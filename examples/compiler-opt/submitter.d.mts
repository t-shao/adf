import type { ExplorationSubmitter, RegisteredWorkflow } from '../../packages/cli/src/index.js';

export function explorationSubmitter(args: readonly string[], entry: string): ExplorationSubmitter | undefined;
export function serveExplorationWorker(workflows: readonly RegisteredWorkflow[], entry: string): boolean;
