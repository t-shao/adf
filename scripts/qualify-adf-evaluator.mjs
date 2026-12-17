import { spawnSync } from 'node:child_process';
import { inspectIsolationCapabilities } from '../packages/runtime/dist/index.js';

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || !['--portable', '--isolated'].includes(mode)) {
  console.error('Usage: pnpm qualify:evaluator --portable|--isolated');
  process.exit(2);
}
const isolated = mode === '--isolated';
if (isolated) {
  const capabilities = inspectIsolationCapabilities();
  if (capabilities.unisolated.selected || !capabilities.candidate.available || !capabilities.agent.available) {
    console.error('BLOCKED: trusted ADF evaluator host is not qualified. No evaluator launched.');
    for (const kind of ['candidate', 'agent']) {
      if (!capabilities[kind].available) console.error(kind + ': ' + capabilities[kind].reason);
    }
    if (capabilities.unisolated.selected) console.error('Unisolated execution is not accepted.');
    process.exit(3);
  }
}
const command = spawnSync('pnpm', [
  'exec','vitest','run','packages/runtime/tests/stage2c.test.ts',
  '--testNamePattern','freezes both fork bindings|rejects an inherited final incumbent|rejects generator permission drift|runs trusted attributed native scoring forks',
], {
  stdio:'inherit',
  env:{...process.env,ADF_TEST_PROFILE:isolated?'system':'portable'},
});
if (command.error || command.status !== 0) {
  console.error(command.error?.message ?? 'Evaluator reference contract failed');
  process.exit(command.status ?? 1);
}
console.log(isolated
  ? 'Existing ADF reference and native scored fork passed on the qualified host.'
  : 'Portable ADF reference and native scored-fork fixtures passed; no real evaluator isolation qualified.');
