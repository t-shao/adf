// Trusted owner entrypoint for this example. Only identifiers cross the browser boundary.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compilerValidation, serveWorkbench } from '../../packages/cli/dist/index.js';

function validation(registry) {
  const directory = dirname(registry);
  return compilerValidation({
    revision: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'),
    registry,
    profile: 'learn',
    policyPath: join(directory, 'validation.json'),
    holdouts: [
      { config: join(directory, 'expand.json'), gateId: 'expand', minImprovement: 2 },
      { config: join(directory, 'preserve.json'), gateId: 'preserve', minImprovement: 0 },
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
  });
}

const args = process.argv.slice(2);
const index = args.indexOf('--registry');
if (index < 0 || !args[index + 1]) throw new Error('Expected --registry FILE');
const registry = args[index + 1];
const { plan, describe } = validation(registry);
if (args.includes('--describe')) {
  process.stdout.write(JSON.stringify(describe()));
} else {
  await serveWorkbench(args, undefined, [plan]);
}
