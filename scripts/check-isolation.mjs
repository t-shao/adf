import { inspectIsolationCapabilities } from '../packages/runtime/dist/index.js';

const [flag, requirement] = process.argv.slice(2);
if (flag !== undefined && (flag !== '--require' || !['agent', 'candidate', 'all'].includes(requirement))) {
  throw new Error('Usage: pnpm isolation [--require agent|candidate|all]');
}

const capabilities = inspectIsolationCapabilities();
console.log(JSON.stringify({ platform: process.platform, ...capabilities }, null, 2));
const required = requirement === 'all' ? ['agent', 'candidate'] : requirement ? [requirement] : [];
const missing = required.filter(name => !capabilities[name].available);
if (missing.length) {
  console.error(`SYSTEM ISOLATION UNAVAILABLE: ${missing.join(', ')}. No security tests were run; use pnpm test:portable for the offline subset.`);
  process.exitCode = 1;
}
