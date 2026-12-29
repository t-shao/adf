import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BudgetExhausted } from './study.mjs';

function validate(message, tasks) {
  assert(message && typeof message === 'object', 'Invalid optimizer message');
  switch (message.kind) {
    case 'evaluate':
      assert(tasks.has(message.taskId), 'Task outside development');
      assert(typeof message.prompt === 'string', 'Invalid evaluation prompt');
      break;
    case 'proposal':
      assert(typeof message.prompt === 'string', 'Invalid proposal');
      break;
    case 'reflect':
      assert(message.modelInput, 'Missing reflection input');
      break;
    case 'log':
      assert(typeof message.message === 'string', 'Invalid optimizer log');
      break;
    case 'done':
      assert.equal(message.gepaVersion, '0.1.4');
      assert(['finished', 'owner_budget'].includes(message.stop));
      break;
    default:
      throw new Error('Unknown optimizer message');
  }
}

async function serve(child, config, callbacks, log) {
  const tasks = new Set([...config.devFeedback, ...config.devPareto]);
  const send = message => {
    log('to-gepa', message);
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let completion;
  send(config);
  for await (const line of lines) {
    assert(!completion, 'Unexpected message after optimizer completion');
    const message = JSON.parse(line);
    validate(message, tasks);
    log('from-gepa', message);
    if (message.kind === 'done') {
      completion = message;
      continue;
    }
    if (message.kind === 'log') continue;
    try {
      let value = null;
      if (message.kind === 'evaluate')
        value = await callbacks.evaluate(message.prompt, message.taskId);
      if (message.kind === 'reflect') value = await callbacks.reflect(message.modelInput);
      if (message.kind === 'proposal') callbacks.proposal(message.prompt);
      send({ status: 'ok', value });
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
      send({ status: 'budget' });
    }
  }
  assert(completion, 'Missing optimizer completion');
  return completion;
}

export async function runOptimizer({ python, config, transcript, callbacks }) {
  const {
    baselinePrompt,
    devFeedback,
    devPareto,
    reflectionMinibatchSize,
    useMerge,
    maxMetricCalls,
    reflectionRemaining,
    mode,
  } = config;
  const input = {
    baselinePrompt,
    devFeedback,
    devPareto,
    reflectionMinibatchSize,
    useMerge,
    maxMetricCalls,
    reflectionRemaining,
    mode,
  };
  const file = openSync(transcript, 'wx', 0o600);
  const log = (direction, message) =>
    writeSync(file, JSON.stringify({ direction, message }) + '\n');
  let scratch;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'adf-rsi-gepa-'));
    const script = fileURLToPath(new URL('./optimizer.py', import.meta.url));
    const child = spawn(python, ['-I', script], {
      cwd: scratch,
      env: { LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exit = new Promise(resolve => {
      child.once('error', error => resolve({ error }));
      child.once('close', code => resolve({ code }));
    });
    child.stdin.on('error', () => child.kill());
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', message => log('stderr', message));
    try {
      const completion = await serve(child, input, callbacks, log);
      const status = await exit;
      if (status.error) throw status.error;
      assert.equal(status.code, 0, 'GEPA subprocess failed');
      return completion;
    } finally {
      child.stdin.end();
      child.kill();
      await exit;
    }
  } finally {
    closeSync(file);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
