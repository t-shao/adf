// Explicit host-only acceptance, never imported by deterministic CI.
import assert from 'node:assert/strict';
import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { canonicalJson, computeBundleDigest, computeGraphDigest } from '../../packages/kernel/dist/index.js';
import { RpcServer } from '../../packages/protocol/dist/index.js';
import { DriverService, hostCompiler, hostPython, hostToolVersion } from '../../packages/runtime/dist/index.js';

const { values } = parseArgs({ options: { 'run-real-codex': { type: 'boolean' }, out: { type: 'string' } } });
function findCodex() {
  const candidates = process.env.ADF_CODEX_EXECUTABLE
    ? [process.env.ADF_CODEX_EXECUTABLE]
    : (process.env.PATH ?? '').split(':').filter(isAbsolute).map(path => join(path, 'codex'));
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK);
      const real = realpathSync(path);
      if (statSync(real).isFile()) return real;
    } catch {
      continue;
    }
  }
  throw new Error('Codex unavailable; set ADF_CODEX_EXECUTABLE');
}
const executable = findCodex();
const codexHome = process.env.CODEX_HOME;
if (!codexHome || !values['run-real-codex']) {
  throw new Error('Set a dedicated debug CODEX_HOME and pass --run-real-codex explicitly');
}
const directory = mkdtempSync(join(tmpdir(), 'adf-real-codex-'));
const fixture = fileURLToPath(new URL('../stage2a-compiler-host/', import.meta.url));
const permissions = { trustedExecution: true };
const driver = new DriverService({
  dataDir: directory,
  trustedCodexExecutables: [executable],
  debugCredentials: { CODEX_HOME: codexHome },
  policy: () => ({ permissionPolicy: permissions }),
});
const server = new RpcServer(driver);
let sequence = 0;
const runId = 'real-codex';

async function call(method, params) {
  const response = await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params });
  if (!response || 'error' in response) {
    throw new Error(JSON.stringify(response?.error));
  }
  const result = response.result;
  return result?.oversized ? JSON.parse(driver.blobs.read(result.blobDigest).toString('utf8')) : result;
}

async function put(bytes) {
  return (await driver.blobs.putBytes(Buffer.from(bytes))).digest;
}

const compiler = hostCompiler();
const verifier = `import json, pathlib, subprocess, sys, os
candidate, tests, expected, result = sys.argv[1:5]
runner = os.environ["ADF_CANDIDATE_RUNNER"]
harness = pathlib.Path("verify_harness.cpp")
harness.write_bytes(pathlib.Path(tests).read_bytes())
compiled = subprocess.run([runner, ${JSON.stringify(compiler)}, candidate, str(harness.resolve()), "-o", "candidate", *sys.argv[5:]], capture_output=True)
if compiled.returncode in (125, 126, 127, 71):
    raise RuntimeError("Candidate isolation unavailable")
if compiled.returncode != 0:
    report = {"hardGatePassed": False, "metrics": {}, "failureCategory": "candidate_compile_error"}
else:
    verified = subprocess.run([runner, str(pathlib.Path("candidate").resolve())], capture_output=True, text=True)
    if verified.returncode in (125, 126, 127, 71):
        raise RuntimeError("Candidate isolation unavailable")
    passed = verified.returncode == 0 and verified.stdout.strip() == pathlib.Path(expected).read_text().strip()
    report = {"hardGatePassed": passed, "metrics": {"equivalence_cases": 16 if passed else 0}}
    if not passed:
        report["failureCategory"] = "correctness_failed"
pathlib.Path(result).write_text(json.dumps(report))
`;

async function manifest() {
  return put(canonicalJson({
    verifierDigest: await put(verifier),
    testSetDigest: await put(readFileSync(join(fixture, 'verify_harness.cpp'))),
    referenceOutputDigest: await put('16 exact numerical equivalence cases passed'),
    toolchain: {
      version: hostToolVersion(compiler),
      verifierExecutable: hostPython(), compilerExecutable: compiler,
      compilerRealPath: realpathSync(compiler),
    },
    compilerArgs: ['-O2', '-std=c++17'],
    metric: 'equivalence_cases',
    direction: 'maximize',
    aggregation: 'count',
  }));
}

function workflow(evalSpecDigest, sourceDigest) {
  const candidate = { kind: 'file' };
  const report = { kind: 'eval-report' };
  const graph = {
    id: 'real-codex', version: 1, inputs: { source: candidate },
    entryNodeId: 'generate',
    nodes: {
      generate: {
        kind: 'exec', runner: { id: 'codex', version: 1 }, activationMode: 'explicit',
        inputs: { source: { ...candidate, required: true } }, outputs: { candidate }, outcomes: ['ok'],
        config: {
          executable,
          sandbox: 'workspace-write',
          instructions: 'Optimize the kernel.cpp source supplied below, keeping the same C ABI and exact numerical equivalence. Return only the complete optimized C++ source as the final message, without Markdown fences. No shell tools or file edits are needed.',
          promptRef: { id: 'kernel-source', version: 1, digest: sourceDigest },
          inputFiles: { source: 'kernel.cpp' },
          outputSpecs: { candidate: { kind: 'file', fromLastMessage: true } },
          successOutcome: 'ok', timeoutMs: 600000,
        },
      },
      evaluate: {
        kind: 'exec', runner: { id: 'shell-evaluator', version: 1 },
        inputs: { candidate: { ...candidate, required: true } }, outputs: { report }, outcomes: ['ok'],
        config: { candidatePort: 'candidate', reportOutputPort: 'report', evalSpecDigest, passOutcome: 'ok', failOutcome: 'ok', timeoutMs: 60000 },
      },
    },
    edges: [
      { id: 'generated', from: 'generate', outcome: 'ok', to: { kind: 'node', nodeId: 'evaluate' } },
      { id: 'evaluated', from: 'evaluate', outcome: 'ok', to: { kind: 'graph_outcome', outcome: 'done' } },
    ],
    outcomes: { done: { outputs: { candidate, report } } },
  };
  const digest = computeGraphDigest(graph);
  const content = { irVersion: 'wf.ir/v1', entry: digest, graphs: { [digest]: graph } };
  return { ...content, bundleDigest: computeBundleDigest(content) };
}

function redact(value) {
  if (typeof value === 'string') {
    return value.split(directory).join('[dataDir]').split(codexHome).join('[debugCredentials]')
      .replace(/(?:\/Users\/|\/home\/|\/Volumes\/|\/private\/|\/tmp\/|\/var\/)[^"'<>\r\n]+/g, '[host path]')
      .replace(/(?:sk-|Bearer\s+)[A-Za-z0-9_.-]+/g, '[secret]');
  }
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/token|credential|secret|api.?key/i.test(key))
      .map(([key, child]) => [key, redact(child)]));
  }
  return value;
}

async function run() {
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1', irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'stage2c-real-codex', version: '1', language: 'javascript' },
  });
  const sourceDigest = await put(readFileSync(join(fixture, 'kernel.cpp')));
  const evalSpecDigest = await manifest();
  const result = await call('run', {
    runId, idempotencyKey: 'run', runMode: 'debug', bundle: workflow(evalSpecDigest, sourceDigest), parameters: {},
    entryArtifacts: { source: { id: 'kernel.cpp', version: 1, digest: sourceDigest, kind: 'file', producerAttemptId: null, parents: [] } },
  });
  const activation = result.waitingReasons.find(reason => reason.code === 'awaiting_submit');
  assert(activation);
  const preview = await call('preview', { runId, mode: 'activation', targetActivationId: activation.activationId });
  assert.equal(preview.status, 'compiled');
  await call('submit', {
    runId, idempotencyKey: 'submit', actorId: 'host-acceptance',
    targetActivationId: activation.activationId, expectedEnvelopeDigest: preview.envelopeDigest,
  });
  await driver.waitForIdle();
  const inspected = await call('inspect', { runId });
  const events = [];
  let afterEventSeq = 0;
  do {
    const page = await call('events', { runId, afterEventSeq });
    for (const event of page.events) {
      events.push(event.oversized ? JSON.parse(driver.blobs.read(event.blobDigest).toString('utf8')) : event);
    }
    afterEventSeq = page.nextCursor;
  } while (afterEventSeq < inspected.headEventSeq);
  const candidate = inspected.outputs?.candidate;
  const report = inspected.outputs?.report;
  const evidence = {
    envelope: preview.envelope, envelopeDigest: preview.envelopeDigest, codexVersion: preview.envelope.payload.codexVersion,
    candidate, evaluationReport: report, events, run: inspected.run, trajectory: inspected.trajectory,
    executionsSummary: inspected.executionsSummary,
  };
  const json = JSON.stringify(redact(evidence), null, 2);
  if (values.out) writeFileSync(values.out, json + '\n', { mode: 0o600 });
  console.log(json);
  assert.equal(inspected.run.status, 'completed');
  assert.equal(report.evalReport.hardGatePassed, true);
  assert.equal(report.evalReport.metrics.equivalence_cases, 16);
  assert.equal(candidate.meta.codexVersion, preview.envelope.payload.codexVersion);
}

try {
  await run();
} catch (error) {
  console.error(JSON.stringify(redact({ error: String(error) })));
  process.exitCode = 1;
} finally {
  await driver.waitForIdle();
  driver.close();
  rmSync(directory, { recursive: true, force: true });
}
