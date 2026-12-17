import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import {
  canonicalJson,
  computeCanonicalDigest as digest,
} from '../../../packages/kernel/dist/index.js';
import {
  BlobStore,
  Compiler,
  hostCompiler,
  hostPython,
  inspectIsolationCapabilities,
  loadHostPolicy,
  PluginRegistry,
} from '../../../packages/runtime/dist/index.js';
import { createCompilerOptGraph } from '../../../packages/runtime/dist/native/compiler-opt.js';
import { NativeReceipts } from '../../../packages/runtime/dist/native/receipts.js';
import { NativeSupervisedShell } from '../../../packages/runtime/dist/native/supervised-shell.js';
import { compilerOptWorkerOperations } from '../../../packages/runtime/dist/native/worker-operations.js';

// Real isolated C++ compilation and execution, with deterministic scores. Not a performance benchmark.
const verifier = `import json,os,subprocess,sys
from pathlib import Path
source, tests, expected, result = map(Path,sys.argv[1:5])
runner = os.environ["ADF_CANDIDATE_RUNNER"]
compiler = json.loads(tests.read_text())["compiler"]
binary = Path("candidate.bin").resolve()
subprocess.run([runner,compiler,str(source),"-o",str(binary)],check=True,timeout=15)
run = subprocess.run([runner,str(binary)],check=True,capture_output=True,text=True,timeout=5)
score, marker = map(int,run.stdout.split())
result.write_text(json.dumps({"hardGatePassed":marker==int(expected.read_text()),"metrics":{"score":score}}))
`;
const capabilities = inspectIsolationCapabilities();
const isolated = process.argv[2] === '--isolated';
assert(
  process.argv.length === 3 && ['--isolated', '--expect-unavailable'].includes(process.argv[2]),
);
assert.equal(capabilities.unisolated.selected, false, 'unisolated execution is prohibited');
assert.equal(capabilities.candidate.available, isolated, capabilities.candidate.reason);

const dir = mkdtempSync(join(tmpdir(), 'adf-stock-compiler-'));
const database = join(dir, 'receipts.sqlite');
const store = new NativeReceipts(database);
try {
  const blobs = new BlobStore(dir);
  const save = async (value) =>
    (await blobs.putBytes(Buffer.from(typeof value === 'string' ? value : canonicalJson(value))))
      .digest;
  const python = hostPython();
  const verifierDigest = await save(verifier);
  const evalSpecDigest = await save({
    verifierDigest,
    testSetDigest: await save({ compiler: hostCompiler() }),
    referenceOutputDigest: await save('7'),
    toolchain: { version: 'native-supervisor-fixture', verifierExecutable: python },
    compilerArgs: [],
    metric: 'score',
    direction: 'maximize',
    aggregation: 'single',
  });
  function shell(inputs, output, program, args) {
    return {
      kind: 'exec',
      runner: { id: 'shell-exec', version: 1 },
      inputs: Object.fromEntries(
        inputs.map((name) => [name, { kind: 'file', required: name !== 'incumbent' }]),
      ),
      outputs: { [output]: { kind: 'file' } },
      outcomes: ['ok'],
      config: {
        executable: python,
        args: ['-I', '-c', program, ...args],
        inputFiles: Object.fromEntries(inputs.map((name) => [name, name])),
        outputSpecs: { [output]: { kind: 'file', relativePath: output } },
        successOutcome: 'ok',
        timeoutMs: 5000,
      },
    };
  }
  const copy =
    'from pathlib import Path; import sys; Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())';
  const nodes = {
    prepareBaseline: shell(['source'], 'baseline', copy, [
      '{{input.source}}',
      '{{output.baseline}}',
    ]),
    generate: shell(
      ['baseline', 'incumbent'],
      'candidate',
      `from pathlib import Path
import sys
score = int(Path("baseline").read_text()) + (3 if Path("incumbent").exists() else 0)
Path(sys.argv[1]).write_text('#include <cstdio>' + chr(10) + 'int main(){std::printf("%d 7", ' + str(score) + ');}' + chr(10))
`,
      ['{{output.candidate}}'],
    ),
    evaluate: {
      kind: 'exec',
      runner: { id: 'shell-evaluator', version: 1 },
      inputs: { candidate: { kind: 'file', required: true } },
      outputs: { report: { kind: 'eval-report' } },
      outcomes: ['pass', 'reject'],
      config: {
        candidatePort: 'candidate',
        reportOutputPort: 'report',
        evalSpecDigest,
        passOutcome: 'pass',
        failOutcome: 'reject',
        timeoutMs: 30000,
      },
    },
    consumeWinner: shell(['best'], 'consumed', copy, ['{{input.best}}', '{{output.consumed}}']),
  };
  const manifestDigest = digest(['compiler-opt/stock/v1', nodes, evalSpecDigest]);
  const policyFile = join(dir, 'policy.json');
  writeFileSync(
    policyFile,
    JSON.stringify({
      trustedExecution: Object.values(nodes).map((node) => ({
        runner: node.runner,
        nodeDigest: digest(node),
      })),
      trustedEvaluators: [verifierDigest],
    }),
    { flag: 'wx' },
  );
  const worker = new NativeSupervisedShell(
    new Compiler(new PluginRegistry(), blobs),
    loadHostPolicy(policyFile),
    blobs,
    store,
  );
  const runId = 'stock-compiler-opt';
  const source = {
    id: 'source',
    version: 1,
    digest: await save('10'),
    kind: 'file',
    producerAttemptId: null,
    parents: [],
  };
  const table = new Map([[source.id, source]]);
  const operations = compilerOptWorkerOperations(
    {
      executeStep: async (request) => {
        const receipt = await worker.executeStep({ ...request, runId, manifestDigest });
        for (const item of Object.values(receipt.outputs)) table.set(item.id, item);
        return receipt;
      },
      resolveArtifact: async (pointer) => {
        const value = table.get(pointer.id);
        assert(value);
        return value;
      },
      resolveIdentity: () => {
        throw Error('Unexpected opaque identity');
      },
      recordIdentity: () => {
        throw Error('Unexpected opaque identity');
      },
    },
    blobs,
    nodes,
  );
  const graph = createCompilerOptGraph(
    operations,
    SqliteSaver.fromConnString(join(dir, 'graph.sqlite')),
  );
  const input = {
    spec: {
      runId,
      source,
      maxIterations: 2,
      evalSpecDigest,
      metric: 'score',
      direction: 'maximize',
      routerThreshold: 13,
    },
  };
  const config = { configurable: { thread_id: runId }, recursionLimit: 20, durability: 'sync' };
  const list = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return db
        .prepare(
          'SELECT runner_id,phase,envelope_digest,supervisor_marker,staged_result_json FROM native_process_receipts ORDER BY execution_seq',
        )
        .all();
    } finally {
      db.close();
    }
  };
  await assert.rejects(
    worker.executeStep({
      runId,
      manifestDigest,
      key: 'forged',
      role: 'evaluate',
      node: nodes.evaluate,
      inputs: { candidate: { ...source, producerAttemptId: 'uncommitted' } },
    }),
    /no committed generator/,
  );
  assert.deepEqual(list(), []);
  if (!isolated) {
    await assert.rejects(graph.invoke(input, config), /candidate_isolation_unavailable/);
    const rows = list().filter((attempt) => attempt.runner_id === 'shell-evaluator');
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].phase, 'succeeded');
    assert.equal(rows[0].staged_result_json, null);
    assert.equal(rows[0].supervisor_marker, null);
    console.log(
      'Unavailable isolation refused before verifier launch; no evaluation report committed.',
    );
  } else {
    const result = await graph.invoke(input, config);
    assert.equal(result.endReason, 'target_met');
    assert.equal(result.incumbent.score, 13);
    assert.equal(result.consumed.digest, result.incumbent.candidate.ref.digest);
    const rows = list();
    assert.equal(rows.length, 6);
    assert(rows.every((row) => row.phase === 'succeeded'));
    const reports = rows
      .filter((row) => row.runner_id === 'shell-evaluator')
      .map((row) => JSON.parse(row.staged_result_json).outputs.report.evalReport);
    assert.deepEqual(
      reports.map((report) => report.metrics.score),
      [10, 13],
    );
    assert(reports.every((report) => report.evalSpecDigest === evalSpecDigest));
    assert.equal(reports[1].generatorEnvelopeDigest, result.incumbent.candidate.envelopeDigest);
    console.log(
      JSON.stringify({
        backend: capabilities.candidate.backend,
        scores: [10, 13],
        winner: 13,
        stockAttempts: 6,
      }),
    );
  }
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
