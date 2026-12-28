import { executeCli } from '../../packages/cli/dist/index.js';
import { compilerOptWorkflow } from '../compiler-opt/workflow.mjs';
import { bugTriageWorkflow } from '../bug-triage/workflow.mjs';
import { explorationSubmitter, serveExplorationWorker } from '../compiler-opt/submitter.mjs';

const workflows = [compilerOptWorkflow, bugTriageWorkflow];
const args = process.argv.slice(2);
if (!serveExplorationWorker(workflows, import.meta.url)) {
  process.exitCode = await executeCli(args, {
    workflows, submitter: explorationSubmitter(args, import.meta.url),
  });
}
