import { executeCli } from '../../packages/cli/dist/index.js';
import { bugTriageWorkflow } from './workflow.mjs';

process.exitCode = await executeCli(process.argv.slice(2), { workflows: [bugTriageWorkflow] });
