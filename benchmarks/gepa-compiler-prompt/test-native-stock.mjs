import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hostCompiler, hostPython, inspectIsolationCapabilities,
} from '../../packages/runtime/dist/index.js';
import { digest } from '../stage3a-benchmark-a-real/host.mjs';
import { runExperiment } from './experiment.mjs';
import { createNativeStockAdapter } from './native-stock.mjs';
import { freezeWorkloads } from './workflow.mjs';

const python = process.env.ADF_GEPA_PYTHON;
if (!python) throw new Error('Set ADF_GEPA_PYTHON to a venv with gepa==0.1.4');
const isolation = inspectIsolationCapabilities();
assert(isolation.agent.available && isolation.candidate.available && !isolation.unisolated.selected,
  'Native stock benchmark requires real Agent and Candidate isolation');
const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-native-stock-'));
try {
  const executable = join(directory, 'codex-fixture');
  writeFileSync(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'codex-cli fixture\\n'; exit 0; fi
test "$OPENAI_API_KEY" = 'offline-only' || exit 31
while [ "$#" -gt 0 ] && [ "$1" != "-o" ]; do shift; done
test "$#" -gt 1 || exit 32
out="$2"
message="$(cat)"
case "$message" in *'fixture-improve'*) score=3;; *'fixture-regress'*) score=1;; *) score=2;; esac
# No model/network: deterministic C++ payload.
printf '#include <cstdio>\\nint main(){std::printf("%%d", %s);}\\n' "$score" > "$out"
`, { mode: 0o700 });
  const compiler = hostCompiler();
  const verifier = `import json, os, subprocess, sys
from pathlib import Path
candidate, tests, expected, report = map(Path, sys.argv[1:5])
assert "harness" in json.loads(tests.read_text())
launcher = os.environ["ADF_CANDIDATE_RUNNER"]
binary = Path("native-gepa-fixture.bin").resolve()
subprocess.run([launcher, ${JSON.stringify(compiler)}, str(candidate), "-o", str(binary)], check=True, timeout=15)
score = int(subprocess.run([launcher, str(binary)], check=True, capture_output=True, text=True, timeout=5).stdout)
report.write_text(json.dumps({"hardGatePassed": score in [1, 2, 3], "metrics": {"speedup": score}}))
`;
  const settings = {
    executable, model: 'fixture-only', codexVersion: 'codex-cli fixture',
    isolation: isolation.agent.backend, candidateIsolation: isolation.candidate.backend,
    toolchain: { version: 'stock-fixture', verifierExecutable: hostPython(), compilerExecutable: compiler },
  };
  const workloads = freezeWorkloads(settings.toolchain, verifier);
  const credentials = { OPENAI_API_KEY: 'offline-only' };
  const approvals = [];
  const adapter = createNativeStockAdapter({
    directory, settings, credentials, approve: async proof => {
      assert.equal(proof.permissions, 'read-only');
      assert.match(proof.envelopeDigest, /^[a-f0-9]{64}$/);
      approvals.push(proof.envelopeDigest);
      return true;
    },
  });
  const host = {
    mode: 'offline', directory, dataDir: join(directory, 'unused-driver'), python,
    settings, workloads, credentials, verifierDigest: digest(verifier), nativeAcceptance: adapter,
    connect: async () => { throw new Error('Legacy Driver not permitted'); },
    reflect: (_input, slot) => slot === 1 ? 'fixture-improve' : 'fixture-regress',
  };
  const result = await runExperiment(host);
  assert.equal(result.acceptance?.comparison?.verdict?.decision, 'accept');
  assert.equal(result.acceptance.before.metrics.speedup, 2);
  assert.equal(result.acceptance.after.metrics.speedup, 3);
  assert.equal(result.acceptance.restartVerified, true);
  assert.equal(approvals.length, 5);
  assert.deepEqual(await runExperiment(host), result);
  assert.equal(approvals.length, 5);
  console.log(JSON.stringify({ backend: 'native-stock', approvals: approvals.length, result: 'accept', restartVerified: true }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
