import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostCompiler, hostToolVersion } from '../../packages/runtime/dist/index.js';
import { connect, get } from '../stage3a-benchmark-a-real/host.mjs';

const [dataDir, runId] = process.argv.slice(2);
assert(dataDir && runId);
const directory = mkdtempSync(join(tmpdir(), 'adf-recovered-'));
const { call, close } = await connect(dataDir);
try {
  const state = await call('inspect', { runId });
  const { bestCandidate, bestReport } = state.outputs;
  const report = JSON.parse(await get(call, bestReport.digest));
  assert.deepEqual(report, bestReport.evalReport);
  const manifest = JSON.parse(await get(call, report.evalSpecDigest));
  const testSet = JSON.parse(await get(call, manifest.testSetDigest));
  const expected = (await get(call, manifest.referenceOutputDigest)).toString();
  const source = join(directory, 'winner.cpp');
  const harness = join(directory, 'harness.cpp');
  const binary = join(directory, 'winner');
  writeFileSync(source, await get(call, bestCandidate.digest));
  writeFileSync(harness, testSet.harness);
  const compiler = manifest.toolchain.compilerExecutable ?? hostCompiler();
  assert.equal(hostToolVersion(compiler), manifest.toolchain.version, 'Frozen compiler version differs');
  execFileSync(compiler, [...manifest.compilerArgs, source, harness, '-o', binary]);
  const verification = execFileSync(binary, { encoding: 'utf8' }).trim();
  assert.equal(verification, expected);
  console.log(JSON.stringify({ bestCandidate, bestReport, verification }));
} finally {
  await close();
  rmSync(directory, { recursive: true, force: true });
}
