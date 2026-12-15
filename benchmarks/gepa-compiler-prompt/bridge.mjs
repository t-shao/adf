import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { hostToolProbeEnvironment } from '../../packages/runtime/dist/index.js';
import { experimentPath } from './workflow.mjs';

const callbackKinds = new Set(['evaluate', 'reflect', 'proposal']);

export function readGepaVersion(python) {
  return execFileSync(
    python,
    ['-I', '-c', 'from importlib.metadata import version; import gepa; print(version("gepa"))'],
    {
      env: hostToolProbeEnvironment(),
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 16 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  ).trim();
}

export async function runOptimizer({ python, config, transcript, callback }) {
  // No host credentials, paths to CAS or held-out data are passed as optimizer inputs.
  const scratch = mkdtempSync(join(tmpdir(), 'adf-gepa-optimizer-'));
  const child = spawn(python, ['-I', experimentPath('optimizer.py')], {
    cwd: scratch,
    env: { LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const log = (direction, message) =>
    appendFileSync(transcript, JSON.stringify({ direction, message }) + '\n', { mode: 0o600 });
  const exit = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stdin.on('error', () => {
    /* A closed channel is checked against child exit. */
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', message => log('stderr', message));
  const send = message => {
    log('to-gepa', message);
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let completion;
  let callbackFailure;
  try {
    send(config);
    for await (const line of lines) {
      log('from-gepa', line);
      assert(!completion, 'Unexpected message after optimizer completion');
      const message = JSON.parse(line);
      if (message.kind === 'done') {
        completion = message;
      } else if (callbackKinds.has(message.kind)) {
        if (callbackFailure) {
          send({ status: 'error' });
          continue;
        }
        try {
          send(await callback(message));
        } catch (error) {
          callbackFailure = error;
          send({ status: 'error' });
        }
      } else {
        assert.equal(message.kind, 'log', 'Unknown optimizer message');
      }
    }
    const status = await exit;
    if (callbackFailure) throw callbackFailure;
    assert.equal(status.code, 0, 'GEPA subprocess failed; see its private transcript');
    assert.equal(completion?.gepaVersion, '0.1.4');
    return completion;
  } finally {
    child.stdin.end();
    lines.close();
    child.kill();
    await exit;
    rmSync(scratch, { recursive: true, force: true });
  }
}
