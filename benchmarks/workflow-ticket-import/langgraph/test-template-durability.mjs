import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { createBugTriageGraph } from '../../../packages/runtime/dist/workflow/bug-triage.js';
import { createCompilerOptGraph } from '../../../packages/runtime/dist/workflow/compiler-opt.js';
import { ReceiptStore } from '../../../packages/runtime/dist/storage/receipt-store.js';

const [mode, root] = process.argv.slice(2);
const reviewThread = 'bug-triage-fixture';
const compilerThread = 'compiler-opt-fixture';
const invocation = (thread_id) => ({
  configurable: { thread_id },
  recursionLimit: 32,
  durability: 'sync',
});

if (!mode) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-template-durability-'));
  const run = (phase, killed = false) => {
    const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), phase, dir], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
    });
    if (killed) assert.equal(proc.signal, 'SIGKILL', proc.stderr);
    else assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout;
  };
  try {
    run('triage-start');
    run('triage-bind-decision', true);
    run('triage-crash-in-fix', true);
    const triage = run('triage-finish');
    run('compiler-crash-in-generate', true);
    const compiler = run('compiler-finish');
    console.log(JSON.stringify({ triage: JSON.parse(triage), compiler: JSON.parse(compiler) }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  const sqlite = join(root, 'receipts.sqlite');
  const ledger = new ReceiptStore(sqlite);
  const saver = SqliteSaver.fromConnString(join(root, 'graph.sqlite'));
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const binding = (key, input, workflow) => ({
    key: JSON.stringify([workflow, key]),
    inputDigest: digest(input),
    manifestDigest: digest(workflow),
  });
  const rows = (workflow) => {
    const connection = new DatabaseSync(sqlite, { readOnly: true });
    try {
      return connection
        .prepare('SELECT id, state, result FROM task_receipts ORDER BY id')
        .all()
        .filter((row) => JSON.parse(row.id)[0] === workflow);
    } finally {
      connection.close();
    }
  };
  const execute = async (workflow, step, request, result, crash = false) => {
    const id = binding(request.key ?? request.operationKey, request, workflow);
    const old = ledger.claimTask(id);
    if (old.state === 'completed') return old.result;
    assert.equal(old.state, 'new');
    ledger.finishTask(id, result);
    if (crash) process.kill(process.pid, 'SIGKILL');
    return result;
  };
  const pendingReview = async (graph, config) => {
    const state = await graph.getState(config);
    assert.deepEqual(state.next, ['review']);
    const pending = state.tasks.flatMap((item) => item.interrupts);
    assert.equal(pending.length, 1);
    return pending[0];
  };
  if (mode.startsWith('triage')) {
    const step = (name, input, result, crash) => execute('bug-triage', name, input, result, crash);
    const graph = createBugTriageGraph(
      {
        reproduce: (input) => step('reproduce', input, 'reproduction'),
        diagnose: (input) => step('diagnose', input, 'diagnosis'),
        fix: (input) => {
          assert.equal(input.previous, input.iteration === 1 ? undefined : 'candidate-1');
          return step(
            'fix',
            input,
            `candidate-${input.iteration}`,
            mode === 'triage-crash-in-fix' && input.iteration === 1,
          );
        },
        verify: (input) => step('verify', input, input.iteration === 1 ? 'reject' : 'pass'),
      },
      saver,
    );
    const config = invocation(reviewThread);
    if (mode === 'triage-start') {
      await graph.invoke(
        { runId: reviewThread, source: 'fixture-source', maxIterations: 2 },
        config,
      );
      assert.deepEqual((await graph.getState(config)).next, ['review']);
    } else if (mode === 'triage-bind-decision') {
      const { id, value } = await pendingReview(graph, config);
      ledger.recordDecision(binding(value.id, value, 'approval'), id, 'approve');
      process.kill(process.pid, 'SIGKILL');
    } else if (mode === 'triage-crash-in-fix') {
      const { id, value } = await pendingReview(graph, config);
      const outcome = ledger.readDecision(binding(value.id, value, 'approval'), id);
      assert.equal(outcome, 'approve');
      const decision = { [id]: { ...value, decision: outcome } };
      await graph.invoke(new Command({ resume: decision }), config);
      assert.fail('expected crash in the first fix');
    } else {
      const snapshot = await graph.getState(config);
      assert.deepEqual(snapshot.next, ['fix']);
      const existing = rows('bug-triage');
      assert.equal(existing.length, 3);
      assert(existing.every((row) => row.state === 'completed'));
      const result = await graph.invoke(null, config);
      assert.equal(result.outcome, 'verified');
      assert.equal(result.candidate, 'candidate-2');
      const complete = rows('bug-triage');
      assert.equal(complete.length, 6);
      for (const row of existing)
        assert.deepEqual(
          complete.find((item) => item.id === row.id),
          row,
        );
      console.log(
        JSON.stringify({
          outcome: result.outcome,
          acceptedOperations: complete.length,
          carry: 'candidate-1',
        }),
      );
    }
  } else {
    const step = (name, input, result, crash) =>
      execute('compiler-opt', name, input, result, crash);
    const ref = (id, digest = 'a'.repeat(64)) => ({ id, version: 1, digest });
    const graph = createCompilerOptGraph(
      {
        prepare: (input) => step('prepare', input, ref('baseline')),
        generate: (input) =>
          step(
            'generate',
            input,
            {
              ref: ref(`candidate-${input.iteration}`),
              attemptId: `generate-${input.iteration}`,
              envelopeDigest: 'c'.repeat(64),
            },
            mode === 'compiler-crash-in-generate' && input.iteration === 1,
          ),
        evaluate: (input) =>
          step('evaluate', input, {
            ref: ref(`report-${input.iteration}`),
            attemptId: `evaluate-${input.iteration}`,
            candidate: input.candidate.ref,
            candidateAttemptId: input.candidate.attemptId,
            generatorEnvelopeDigest: input.candidate.envelopeDigest,
            evaluator: { id: 'fixture', version: 1, envelopeDigest: 'f'.repeat(64) },
            evalSpecDigest: input.spec.evalSpecDigest,
            hardPassed: true,
            metrics: { score: 10 },
          }),
        consume: (input) => step('consume', input, input.winner.candidate.ref),
      },
      saver,
    );
    const config = invocation(compilerThread);
    if (mode === 'compiler-crash-in-generate') {
      await graph.invoke(
        {
          spec: {
            runId: compilerThread,
            source: ref('source'),
            maxIterations: 2,
            evalSpecDigest: 'b'.repeat(64),
            metric: 'score',
            direction: 'maximize',
          },
        },
        config,
      );
      assert.fail('expected crash in generation');
    } else {
      assert.deepEqual((await graph.getState(config)).next, ['generate']);
      const before = rows('compiler-opt');
      assert.equal(before.length, 2);
      const result = await graph.invoke(null, config);
      assert.equal(result.endReason, 'budget_exhausted');
      assert.equal(result.incumbent.candidate.ref.id, 'candidate-1');
      const complete = rows('compiler-opt');
      assert.equal(complete.length, 6);
      for (const row of before)
        assert.deepEqual(
          complete.find((item) => item.id === row.id),
          row,
        );
      console.log(
        JSON.stringify({
          outcome: result.endReason,
          incumbent: result.incumbent.candidate.ref.id,
          acceptedOperations: complete.length,
        }),
      );
    }
  }
  ledger.close();
}
