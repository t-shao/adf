import { executeCli } from '../../packages/cli/dist/index.js';
import { compilerOptWorkflow } from './workflow.mjs';

import { explorationSubmitter, serveExplorationWorker } from './submitter.mjs';
const workflows = [compilerOptWorkflow];
const args = process.argv.slice(2);
if (!serveExplorationWorker(workflows, import.meta.url)) {
  process.exitCode = await executeCli(args, {
    workflows, submitter: explorationSubmitter(args, import.meta.url),
  });
}
