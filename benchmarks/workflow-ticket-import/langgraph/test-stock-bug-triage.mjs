import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Command } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import {
  canonicalJson,
  computeCanonicalDigest as digest,
} from '../../../packages/kernel/dist/index.js';
import {
  BlobStore,
  Compiler,
  hostPython,
  loadHostPolicy,
  PluginRegistry,
} from '../../../packages/runtime/dist/index.js';
import { createBugTriageGraph } from '../../../packages/runtime/dist/native/bug-triage.js';
import { NativeReceipts } from '../../../packages/runtime/dist/native/receipts.js';
import { NativeSupervisedShell } from '../../../packages/runtime/dist/native/supervised-shell.js';
import { bugTriageWorkerOperations } from '../../../packages/runtime/dist/native/worker-operations.js';

const [mode, dir] = process.argv.slice(2);
const runId = 'stock-bug-triage';
const config = { configurable: { thread_id: runId }, recursionLimit: 32, durability: 'sync' };
if (!mode) {
  const temp = mkdtempSync(join(tmpdir(), 'adf-stock-native-'));
  try {
    function invoke(phase, signal = null) {
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), phase, temp], {
        env: { ...process.env, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
        encoding: 'utf8',
        timeout: 35_000,
      });
      assert.equal(result.signal, signal, result.stderr || result.error?.message);
      if (!signal) assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    }
    invoke('prepare');
    invoke('kill-after-stock-output', 'SIGKILL');
    const proof = JSON.parse(invoke('recover'));
    assert.deepEqual(proof, {
      outcome: 'verified',
      data: 'corrected',
      successfulAttempts: 6,
      resumedFirstFix: true,
    });
    console.log(JSON.stringify(proof));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
} else {
  const python = hostPython();
  function shell(inputs, output, program, args) {
    return {
      kind: 'exec',
      runner: { id: 'shell-exec', version: 1 },
      inputs: Object.fromEntries(
        inputs.map((name) => [name, { kind: 'file', required: name !== 'previous' }]),
      ),
      outputs: output ? { [output]: { kind: 'file' } } : {},
      outcomes: output ? ['ok'] : ['pass', 'reject'],
      config: {
        executable: python,
        args: ['-I', '-c', program, ...args],
        timeoutMs: 5000,
        inputFiles: Object.fromEntries(inputs.map((name) => [name, name])),
        outputSpecs: output ? { [output]: { kind: 'file', relativePath: output } } : {},
        successOutcome: output ? 'ok' : 'pass',
        ...(output ? {} : { nonZeroExitOutcome: 'reject' }),
      },
    };
  }
  const copy =
    'from pathlib import Path; import sys; Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())';
  const nodes = {
    reproduce: shell(['source'], 'reproduction', copy, [
      '{{input.source}}',
      '{{output.reproduction}}',
    ]),
    diagnose: shell(['reproduction'], 'diagnosis', copy, [
      '{{input.reproduction}}',
      '{{output.diagnosis}}',
    ]),
    fix: shell(
      ['reproduction', 'diagnosis', 'previous'],
      'candidate',
      'from pathlib import Path; import sys; assert Path("reproduction").read_text()==Path("diagnosis").read_text(); p=Path("previous"); assert not p.exists() or p.read_text()=="incorrect"; Path(sys.argv[1]).open("x").write("corrected" if p.exists() else "incorrect")',
      ['{{output.candidate}}'],
    ),
    verify: shell(
      ['candidate'],
      null,
      'from pathlib import Path; import sys; sys.exit(0 if Path("candidate").read_text()=="corrected" else 7)',
      [],
    ),
  };
  const manifestDigest = digest(['stock-bug-triage/v1', nodes]);
  const policyPath = join(dir, 'policy.json');
  if (mode === 'prepare')
    writeFileSync(
      policyPath,
      JSON.stringify({
        trustedExecution: Object.values(nodes).map((node) => ({
          runner: node.runner,
          nodeDigest: digest(node),
        })),
      }),
      { flag: 'wx' },
    );
  const database = join(dir, 'receipts.sqlite');
  const store = new NativeReceipts(database);
  const blobs = new BlobStore(dir);
  const worker = new NativeSupervisedShell(
    new Compiler(new PluginRegistry(), blobs),
    loadHostPolicy(policyPath),
    blobs,
    store,
  );
  const readIdentity = (id) => JSON.parse(blobs.read(id, 16_384).toString());
  const recordIdentity = async (artifact) =>
    (await blobs.putBytes(Buffer.from(canonicalJson(artifact)))).digest;
  const graph = createBugTriageGraph(
    bugTriageWorkerOperations(
      {
        executeStep: (request) => worker.executeStep({ ...request, runId, manifestDigest }),
        resolveArtifact: () => {
          throw new Error('bug-triage uses immutable descriptor identities');
        },
        resolveIdentity: async (id) => readIdentity(id),
        recordIdentity,
      },
      nodes,
    ),
    SqliteSaver.fromConnString(join(dir, 'graph.sqlite')),
  );
  const counts = () => {
    const connection = new DatabaseSync(database, { readOnly: true });
    try {
      return connection
        .prepare(
          'SELECT attempt_id,phase,launch_token FROM native_process_receipts ORDER BY execution_seq',
        )
        .all();
    } finally {
      connection.close();
    }
  };
  if (mode === 'prepare') {
    const source = await blobs.putBytes(Buffer.from('original'));
    const identity = await recordIdentity({
      id: 'source',
      version: 1,
      digest: source.digest,
      kind: 'file',
      producerAttemptId: null,
      parents: [],
    });
    await graph.invoke({ runId, source: identity, maxIterations: 2 }, config);
    assert.equal(counts().length, 2);
  } else if (mode === 'kill-after-stock-output') {
    const snapshot = await graph.getState(config);
    const [event] = snapshot.tasks.flatMap((task) => task.interrupts);
    assert(event);
    const binding = { key: event.value.id, inputDigest: digest(event.value), manifestDigest };
    store.recordDecision(binding, event.id, 'approve');
    const approval = store.readDecision(binding, event.id);
    assert.equal(approval, 'approve');
    store.finishProcess = () => process.kill(process.pid, 'SIGKILL');
    await graph.invoke(
      new Command({ resume: { [event.id]: { ...event.value, decision: approval } } }),
      config,
    );
    assert.fail('expected kill after first fix stopped');
  } else {
    const before = counts();
    assert.equal(before.length, 3);
    assert.equal(before[2].phase, 'launched');
    const snapshot = await graph.getState(config);
    assert.deepEqual(snapshot.next, ['fix']);
    const result = await graph.invoke(null, config);
    const after = counts();
    assert.equal(after.length, 6);
    assert(after.every((row) => row.phase === 'succeeded'));
    const data = blobs.read(readIdentity(result.candidate).digest).toString();
    console.log(
      JSON.stringify({
        outcome: result.outcome,
        data,
        successfulAttempts: after.length,
        resumedFirstFix:
          after[2].attempt_id === before[2].attempt_id &&
          after[2].launch_token === before[2].launch_token,
      }),
    );
  }
  store.close();
}
