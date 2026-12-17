import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { createBugTriageGraph } from '../../../packages/runtime/dist/native/bug-triage.js';
import { createCompilerOptGraph } from '../../../packages/runtime/dist/native/compiler-opt.js';
import { taskAdapter } from './task-adapter.mjs';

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
  const ledger = taskAdapter(join(root, 'tasks.sqlite'));
  const saver = SqliteSaver.fromConnString(join(root, 'graph.sqlite'));
  const approvalFile = join(root, 'review.json');
  const execute = async (workflow, step, request, result, crash = false) => {
    const serialized = await ledger.submit(
      { workflow, step, request },
      async () => JSON.stringify(result),
      () => {
        if (crash) process.kill(process.pid, 'SIGKILL');
      },
    );
    return JSON.parse(serialized);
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
      const state = await graph.getState(config);
      assert.deepEqual(state.next, ['review']);
      const pending = state.tasks.flatMap((item) => item.interrupts);
      assert.equal(pending.length, 1);
      const { id, value } = pending[0];
      writeFileSync(approvalFile, JSON.stringify({ [id]: { ...value, decision: 'approve' } }), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      process.kill(process.pid, 'SIGKILL');
    } else if (mode === 'triage-crash-in-fix') {
      const decision = JSON.parse(readFileSync(approvalFile, 'utf8'));
      await graph.invoke(new Command({ resume: decision }), config);
      assert.fail('expected crash in the first fix');
    } else {
      const snapshot = await graph.getState(config);
      assert.deepEqual(snapshot.next, ['fix']);
      const existing = ledger.rows();
      assert.equal(existing.filter((row) => JSON.parse(row.binding).step === 'fix').length, 1);
      const result = await graph.invoke(null, config);
      assert.equal(result.outcome, 'verified');
      assert.equal(result.candidate, 'candidate-2');
      const complete = ledger
        .rows()
        .filter((row) => JSON.parse(row.binding).workflow === 'bug-triage');
      assert.equal(complete.length, 6);
      assert(
        complete.some(
          (row) => row.id === existing.find((row) => JSON.parse(row.binding).step === 'fix').id,
        ),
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
      const before = ledger
        .rows()
        .filter((row) => JSON.parse(row.binding).workflow === 'compiler-opt');
      assert.equal(before.length, 2);
      const result = await graph.invoke(null, config);
      assert.equal(result.endReason, 'budget_exhausted');
      assert.equal(result.incumbent.candidate.ref.id, 'candidate-1');
      const complete = ledger
        .rows()
        .filter((row) => JSON.parse(row.binding).workflow === 'compiler-opt');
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
