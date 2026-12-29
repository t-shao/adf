import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskAdapter } from './task-adapter.mjs';

const cli = fileURLToPath(new URL('../../../examples/ticket-import/host.mjs', import.meta.url));
const parent = mkdtempSync(join(tmpdir(), 'adf-cli-'));
const state = join(parent, 'fresh');
const legacy = join(parent, 'legacy');
const run = (directory, options = [], testFlags = {}) =>
  spawnSync(process.execPath, [cli, '--data-dir', directory, ...options], {
    encoding: 'utf8',
    timeout: 25000,
    env: { ...process.env, ...testFlags },
  });
try {
  const help = run(state, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /examples\/ticket-import\/host.mjs/);
  assert(!existsSync(state));
  const killed = run(state, ['--parallel-validation'], { ADF_TEST_KILL_AFTER_ACCEPT: '1' });
  assert.notEqual(killed.status, 0, killed.stderr);
  assert(!existsSync(join(state, 'report.json')));
  const tasks = taskAdapter(join(state, 'tasks.sqlite'));
  try {
    const accepted = tasks.rows();
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].status, 'accepted');
    const wrong = run(state, ['--resume']);
    assert.notEqual(wrong.status, 0);
    assert.match(wrong.stderr, /same workflow and parallel-validation/);
    const recovered = run(state, ['--parallel-validation', '--resume']);
    assert.equal(recovered.status, 0, recovered.stderr);
    const report = JSON.parse(recovered.stdout);
    assert.deepEqual(report.delivered, ['A', 'B']);
    assert.equal(report.hardGatePassed, true);
    assert.deepEqual(tasks.rows(), accepted);
    const terminal = run(state, ['--parallel-validation', '--resume']);
    assert.equal(terminal.status, 0, terminal.stderr);
    assert.deepEqual(JSON.parse(terminal.stdout), report);
    assert.deepEqual(tasks.rows(), accepted);
  } finally {
    tasks.close();
  }
  mkdirSync(legacy, { mode: 0o700 });
  const invalidState = run(legacy, ['--resume']);
  assert.notEqual(invalidState.status, 0);
  assert.match(invalidState.stderr, /not a ticket-import run directory/);
  assert(!existsSync(join(legacy, 'ticket-import.lock')));
  const clean = run(join(parent, 'clean'));
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(JSON.parse(clean.stdout).hardGatePassed, true);
  console.log(
    JSON.stringify({
      workflowCli: 'pass',
      repeatedAcceptedTask: false,
      terminalReceiptStable: true,
      oldDirectoryUntouched: true,
    }),
  );
} finally {
  rmSync(parent, { recursive: true, force: true });
}
