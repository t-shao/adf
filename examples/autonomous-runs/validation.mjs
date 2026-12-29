// Trusted owner entrypoint for this example. Only identifiers cross the browser boundary.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serveWorkbench } from '../../packages/cli/dist/index.js';

import { sampleValidation } from '../compiler-opt/validation.mjs';
import { compilerOptWorkflow } from '../compiler-opt/workflow.mjs';
import { explorationSubmitter } from '../compiler-opt/submitter.mjs';
import { bugTriageWorkflow } from '../bug-triage/workflow.mjs';

function validation(registry) {
  const directory = dirname(registry);
  return sampleValidation({
    revision: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
    registry,
    profile: 'learn',
    developmentInputs: [
      { text: 'x 0 + 3 +', family: 'zero-before-offset' },
      { text: 'x 1 * 5 *', family: 'multiply-chain' },
    ],
    policyPath: join(directory, 'validation.json'),
    holdouts: [
      { config: join(directory, 'expand.json'), family: 'zero-after-offset', gateId: 'expand', minImprovement: 2 },
      { config: join(directory, 'preserve.json'), family: 'multiply-add', gateId: 'preserve', minImprovement: 0 },
    ],
    basis: {
      strategy: 'identity',
      metric: 'instructions',
      direction: 'minimize',
      trialThreshold: 4,
      medianThreshold: 3,
      minTasks: 2,
      minCandidatesPerTask: 1,
      minTrials: 1,
    },
    summary: '将已验证的恒等运算消除扩展到程序的所有位置',
    change: { kind: 'prompt', text: '扫描全程序，删除一组不改变栈顶值的加零或乘一操作。' },
  }, args.includes('--describe'));
}

const args = process.argv.slice(2);
const index = args.indexOf('--registry');
if (index < 0 || !args[index + 1]) throw new Error('Expected --registry FILE');
const registry = args[index + 1];
const { plan, describe } = validation(registry);
if (args.includes('--describe')) {
  process.stdout.write(JSON.stringify(describe()));
} else {
  await serveWorkbench(args, { workflows: [compilerOptWorkflow, bugTriageWorkflow], submitter: explorationSubmitter(args, new URL('./host.mjs', import.meta.url)), plans: [plan] });
}
