// Explicit host acceptance; no model call without --run-real-agy.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  canonicalJson, computeBundleDigest, computeCanonicalDigest, computeGraphDigest,
} from '../../packages/kernel/dist/index.js';
import { RpcServer } from '../../packages/protocol/dist/index.js';
import { DriverService, hostCompiler, hostPython, hostToolVersion, resolveHostTool } from '../../packages/runtime/dist/index.js';

const { values } = parseArgs({
  options: {
    'run-real-agy': { type: 'boolean' },
    'run-mock': { type: 'boolean' },
    out: { type: 'string' },
  },
});
assert(!(values['run-real-agy'] && values['run-mock']), 'Choose a single execution mode');
const real = values['run-real-agy'] === true;
const mock = values['run-mock'] === true;
const mode = real ? 'real' : mock ? 'mock' : 'dry';
const fixture = fileURLToPath(new URL('../stage2a-compiler-host/', import.meta.url));
const source = readFileSync(join(fixture, 'kernel.cpp'), 'utf8');
const credentials = real ? {
  ...(process.env.AGY_HOME ? { AGY_HOME: realpathSync(process.env.AGY_HOME) } : {}),
  ...(process.env.GOOGLE_API_KEY ? { GOOGLE_API_KEY: process.env.GOOGLE_API_KEY } : {}),
  ...(process.env.GEMINI_API_KEY ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY } : {}),
} : mock ? { GOOGLE_API_KEY: 'synthetic-mock-only' } : {};
if (real) {
  assert(Object.keys(credentials).length, 'Supply dedicated AGY_HOME or explicit AGY API key');
}
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'adf-real-agy-')));
const executable = real ? resolveHostTool(process.env.ADF_AGY_EXECUTABLE ?? 'agy') : join(directory, 'fake-agy');
if (!real) {
  const response = JSON.stringify({ response: source });
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.5.26; exit 0; fi
printf '%s' '${response.replaceAll("'", "'\"'\"'")}'
`,
    { mode: 0o700 },
  );
}

const trustedNodes = new Set();
const driver = new DriverService({
  dataDir: directory,
  trustedAgyExecutables: [executable],
  allowSystemCodex: false,
  debugCredentials: { agy: credentials },
  policy: (facts, nodeId) => {
    const nodes = Object.values(facts.bundle.graphs)
      .map(graph => graph.nodes[nodeId])
      .filter(Boolean);
    return nodes.length && nodes.every(node => trustedNodes.has(computeCanonicalDigest(node)))
      ? { permissionPolicy: { trustedExecution: true } }
      : {};
  },
});
const server = new RpcServer(driver);
const runId = `agy-${mode}`;
let sequence = 0;

async function call(method, params) {
  const response = await server.dispatch({ jsonrpc: '2.0', id: ++sequence, method, params });
  if (!response || 'error' in response) {
    throw new Error(`RPC ${method} failed: ${response?.error?.data?.code ?? 'unknown'}`);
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
    id: 'real-agy', version: 1, inputs: { source: candidate },
    entryNodeId: 'generate',
    nodes: {
      generate: {
        kind: 'exec',
        runner: { id: 'agy', version: 1 },
        activationMode: 'explicit',
        inputs: { source: { ...candidate, required: true } },
        outputs: { candidate },
        outcomes: ['ok'],
        config: {
          executable,
          sandbox: true,
          mode: 'plan',
          instructions: 'Optimize the supplied kernel.cpp while preserving the C ABI and exact numerical equivalence. Return ONLY complete compilable C++ source, without Markdown fences. No tools, file edits, or shell commands are needed.',
          promptRef: { id: 'kernel-source', version: 1, digest: sourceDigest },
          inputFiles: { source: 'kernel.cpp' },
          outputSpecs: { candidate: { kind: 'file', fromResponse: true } },
          successOutcome: 'ok',
          timeoutMs: 600000,
          ...(real && process.env.ADF_AGY_MODEL ? { model: process.env.ADF_AGY_MODEL } : {}),
        },
      },
      evaluate: {
        kind: 'exec',
        runner: { id: 'shell-evaluator', version: 1 },
        inputs: { candidate: { ...candidate, required: true } },
        outputs: { report },
        outcomes: ['ok'],
        config: {
          candidatePort: 'candidate',
          reportOutputPort: 'report',
          evalSpecDigest,
          passOutcome: 'ok',
          failOutcome: 'ok',
          timeoutMs: 60000,
        },
      },
    },
    edges: [
      { id: 'generated', from: 'generate', outcome: 'ok', to: { kind: 'node', nodeId: 'evaluate' } },
      { id: 'evaluated', from: 'evaluate', outcome: 'ok', to: { kind: 'graph_outcome', outcome: 'done' } },
    ],
    outcomes: { done: { outputs: { candidate, report } } },
  };
  for (const node of Object.values(graph.nodes)) {
    trustedNodes.add(computeCanonicalDigest(node));
  }
  const digest = computeGraphDigest(graph);
  const content = { irVersion: 'wf.ir/v1', entry: digest, graphs: { [digest]: graph } };
  return { ...content, bundleDigest: computeBundleDigest(content) };
}

// Only select non-secret evidence fields. Never serialize raw prompts, logs, credentials,
// environment, executable paths, or model responses.
function artifactEvidence(ref) {
  return ref && {
    id: ref.id,
    version: ref.version,
    digest: ref.digest,
    kind: ref.kind,
    producerAttemptId: ref.producerAttemptId,
    parents: ref.parents,
  };
}

function publish(evidence) {
  const json = JSON.stringify(evidence, null, 2);
  if (values.out) {
    writeFileSync(values.out, json + '\n', { mode: 0o600 });
  }
  console.log(json);
}

async function run() {
  await call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'stage3a-real-agy', version: '1', language: 'javascript' },
  });
  const sourceDigest = await put(source);
  const evalSpecDigest = await manifest();
  const result = await call('run', {
    runId, idempotencyKey: 'run', runMode: real || mock ? 'debug' : 'production',
    bundle: workflow(evalSpecDigest, sourceDigest), parameters: {},
    entryArtifacts: { source: { id: 'kernel.cpp', version: 1, digest: sourceDigest,
      kind: 'file', producerAttemptId: null, parents: [] } },
  });
  const activation = result.waitingReasons.find(reason => reason.code === 'awaiting_submit');
  assert(activation, 'AGY must await explicit submission');
  const preview = await call('preview', { runId, mode: 'activation', targetActivationId: activation.activationId });
  assert.equal(preview.status, 'compiled');
  const payload = preview.envelope.payload;
  const evidence = {
    mode, requestedRealAgy: real, ...(real ? {} : { modelInvoked: false }), runner: preview.envelope.plugin,
    agyVersion: payload.agyVersion, envelopeDigest: preview.envelopeDigest,
    settingsDigest: payload.settingsDigest, jsonSchemaDigest: payload.jsonSchemaDigest,
    sandbox: payload.sandbox, evalSpecDigest, sourceDigest,
    compilerArgs: ['-O2', '-std=c++17'], isolation: preview.envelope.toolPermissions.agy.isolation,
  };
  if (!real && !mock) {
    publish({ ...evidence, modelInvoked: false, status: 'preview_only' });
    return;
  }
  await call('submit', {
    runId, idempotencyKey: 'submit', actorId: 'host-acceptance',
    targetActivationId: activation.activationId, expectedEnvelopeDigest: preview.envelopeDigest,
  });
  await driver.waitForIdle();
  const inspected = await call('inspect', { runId });
  const candidate = inspected.outputs?.candidate;
  const report = inspected.outputs?.report;
  const evaluation = report?.evalReport;
  assert.equal(inspected.run.status, 'completed');
  assert.equal(evaluation.hardGatePassed, true);
  assert.equal(evaluation.metrics.equivalence_cases, 16);
  assert.equal(evaluation.evalSpecDigest, evalSpecDigest);
  assert.equal(evaluation.generatorEnvelopeDigest, preview.envelopeDigest);
  assert.equal(candidate.meta.agyVersion, payload.agyVersion);
  publish({
    ...evidence,
    status: inspected.run.status,
    headEventSeq: inspected.headEventSeq,
    candidate: artifactEvidence(candidate),
    report: artifactEvidence(report),
    evaluation: evaluation && {
      hardGatePassed: evaluation.hardGatePassed,
      equivalenceCases: evaluation.metrics.equivalence_cases,
      evalSpecDigest: evaluation.evalSpecDigest,
      generatorEnvelopeDigest: evaluation.generatorEnvelopeDigest,
      evaluator: evaluation.evaluator,
      candidatePointer: evaluation.candidatePointer,
    },
  });
}

try {
  await run();
} catch {
  console.error('AGY acceptance failed; no successful closure claimed. Inspect local host configuration.');
  process.exitCode = 1;
} finally {
  await driver.waitForIdle();
  driver.close();
  rmSync(directory, { recursive: true, force: true });
}
