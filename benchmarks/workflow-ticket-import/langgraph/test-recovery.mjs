import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflow } from './workflow.mjs';
import { taskAdapter } from './task-adapter.mjs';
const [mode, childDir] = process.argv.slice(2);
if (!mode) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-native-recovery-'));
  const run = (mode, extra = {}) =>
    spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, dir], {
      encoding: 'utf8',
      timeout: 25000,
      env: { ...process.env, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false', ...extra },
    });
  const seed = run('seed');
  assert.equal(seed.status, 0, seed.stderr);
  const killed = run('run', { ADF_TEST_KILL_AFTER_ACCEPT: '1' });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const resume = run('resume');
  assert.equal(resume.status, 0, resume.stderr);
  console.log(resume.stdout);
} else {
  assert.equal(process.env.LANGSMITH_TRACING, 'false');
  const app = await workflow(childDir, { parallel: true });
  const file = join(childDir, 'anchor.json');
  if (mode === 'seed') {
    const source = await app.seed(
      'pilot',
      [
        { id: 'A', title: 'Print invoice' },
        { id: 'C', summary: 'Schedule pickup' },
      ],
      { required: { A: 'Print invoice' }, recoverable: { C: 'Schedule pickup' } },
    );
    const s = await app.graph.getState(source);
    const anchor = await app.fork(source, {
      ...app.data(s.values.manifestId),
      skill: 'legacy-if-present',
    });
    writeFileSync(file, JSON.stringify(anchor));
  } else {
    const anchor = JSON.parse(readFileSync(file));
    const config = {
      configurable: { thread_id: anchor.configurable.thread_id },
      durability: 'sync',
    };
    const tasks = taskAdapter(join(childDir, 'tasks.sqlite'));
    if (mode === 'resume') {
      const before = tasks.rows();
      assert.equal(before.length, 1);
      assert.equal(before[0].status, 'accepted');
      assert.equal((await app.graph.getState(config)).values.candidateReceipt, undefined);
      assert.throws(() => tasks.get(before[0].id, { modified: true }), /binding mismatch/);
      assert.throws(() => tasks.get('missing', {}), /unknown task/);
      await assert.rejects(
        tasks.submit({ unknown: true }, async () => {
          throw new Error('simulated uncertain execution');
        }),
        /uncertain execution/,
      );
      await assert.rejects(
        tasks.submit({ unknown: true }, async () => assert.fail('unsafe rerun')),
        /outcome unknown/,
      );
    }
    const values = await app.graph.invoke(null, config);
    assert.equal(mode, 'resume');
    const evidence = app.evidence(values);
    assert.deepEqual(evidence.delivered, ['A', 'C']);
    assert.equal(
      app.effects.some((e) => e.step === 'import'),
      false,
    );
    assert.equal(tasks.rows().filter((r) => r.status === 'accepted').length, 1);
    console.log(
      JSON.stringify({
        hardKill: 'after accept before graph checkpoint',
        replayedImport: false,
        accepted: 1,
        verifier: evidence.artifact.evalReport.validation,
        recovered: evidence.delivered,
        mismatchAndUnknown: 'fail closed',
      }),
    );
  }
}
