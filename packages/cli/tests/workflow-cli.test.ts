import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest } from '@adf/kernel';
import { BlobStore, hostPython } from '@adf/runtime';
import { FileLock } from '@adf/runtime/host';
import { expect, it } from 'vitest';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { TemplateAssets } from '../src/templates/assets.js';
import { sampleConfig } from './sample-workflows.js';

const cli = fileURLToPath(new URL('../../../examples/bug-triage/host.mjs', import.meta.url));
// A successful default CLI run must not even load the old Driver or Inspector.
const guard = Buffer.from(`
  import { registerHooks } from 'node:module';
  registerHooks({ load(url, context, next) {
    if (['/dist/driver.js','/dist/stdio-entry.js','/dist/legacy-entry.js','/dist-archive/legacy-entry.js','/dist/web/server.js']
      .some(path => url.endsWith(path))) throw new Error('Legacy module reached by CLI: ' + url);
    return next(url, context);
  } });
`).toString('base64');
const guardEnv = {
  ...process.env,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=data:text/javascript;base64,${guard}`]
    .filter(Boolean)
    .join(' '),
};

async function checkBrowserEndpoint(state: string, policy: string, digest: string) {
  const child = spawn(process.execPath, [cli, 'web', '--data-dir', state, '--policy', policy], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const pending = once(child, 'exit');
  const lines = createInterface({ input: child.stderr });
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    if (first.done || !first.value.startsWith('http://127.0.0.1:'))
      throw new Error(`Viewer did not bind only to loopback: ${first.value ?? ''}`);
    const address = new URL(first.value);
    const token = new URLSearchParams(address.hash.slice(1)).get('token');
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const status = `${address.origin}/api/workflow/status`;
    const headers = { 'x-adf-session-token': token! };
    expect((await fetch(status)).status).toBe(403);
    const page = await fetch(address.origin);
    expect(await page.text()).toContain('ADF Inspector');
    const app = await fetch(`${address.origin}/ui/app.js`);
    expect(app.headers.get('content-type')).toContain('text/javascript');
    expect(await app.text()).toContain('./client.js');
    const workspace = await fetch(`${address.origin}/api/workspace`, { headers });
    expect(await workspace.json()).toMatchObject({
      single: true,
      access: 'read',
      runs: [{ id: 'current', phase: 'verified' }],
    });
    const output = await fetch(status, { headers });
    expect(await output.json()).toMatchObject({ status: 'verified', outputs: [{ digest }] });
    const file = await fetch(`${address.origin}/api/workflow/artifact/${digest}`, { headers });
    expect(await file.text()).toBe('fixed');
    const forbidden = await fetch(`${address.origin}/api/workflow/decide`, {
      method: 'POST',
      headers,
    });
    expect(forbidden.status).toBe(405);
  } finally {
    lines.close();
    child.kill('SIGTERM');
    await pending;
  }
}

async function decideInBrowser(state: string, policy: string, approval: string, outcome: string) {
  const child = spawn(
    process.execPath,
    [cli, 'web', '--data-dir', state, '--policy', policy, '--allow-decisions'],
    { stdio: ['ignore', 'ignore', 'pipe'], env: guardEnv },
  );
  const pending = once(child, 'exit');
  const lines = createInterface({ input: child.stderr });
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    if (first.done || !first.value.startsWith('http://127.0.0.1:'))
      throw new Error('Review did not bind to loopback');
    const address = new URL(first.value);
    const token = new URLSearchParams(address.hash.slice(1)).get('token')!;
    const headers = { 'x-adf-session-token': token, 'content-type': 'application/json' };
    const statusUrl = `${address.origin}/api/workflow/status`;
    const decide = (body: object, origin?: string) =>
      fetch(`${address.origin}/api/workflow/decide`, {
        method: 'POST',
        headers: origin ? { ...headers, origin } : headers,
        body: JSON.stringify(body),
      });
    const stateBefore = await (await fetch(statusUrl, { headers })).json();
    expect(stateBefore.executions).toEqual({
      truncated: false,
      entries: ['completed', 'completed'],
    });
    expect(stateBefore.review.approval).toBe(approval);
    const diagnosis = await fetch(
      `${address.origin}/api/workflow/artifact/${stateBefore.review.artifact}`,
      { headers },
    );
    expect(await diagnosis.text()).toBe('bad');
    const body = { approval, decision: outcome };
    expect((await decide(body)).status).toBe(403);
    expect((await decide(body, 'http://elsewhere.invalid')).status).toBe(403);
    expect((await decide({ ...body, policy }, address.origin)).status).toBe(400);
    expect((await decide({ ...body, approval: 'old' }, address.origin)).status).toBe(409);
    expect(await (await fetch(statusUrl, { headers })).json()).toEqual(stateBefore);
    const submitted = decide(body, address.origin);
    if (outcome === 'approve') {
      try {
        const receipts = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
        try {
          const count = receipts.prepare(
            "SELECT count(*) AS n FROM process_receipts WHERE phase='launched'",
          );
          for (let tries = 0; tries < 100 && count.get()?.n !== 1; tries++) await delay(20);
          expect(count.get()?.n).toBe(1);
          const midRun = await fetch(statusUrl, { headers });
          expect(midRun.status).toBe(200);
          const update = await midRun.json();
          expect(update.nextStage).toBe('fix');
          expect(update.executions.entries[0]).toBe('not_confirmed');
        } finally {
          receipts.close();
        }
      } finally {
        await submitted;
      }
    }
    expect((await submitted).status).toBe(200);
    expect((await decide(body, address.origin)).status).toBe(409);
    const opposite = outcome === 'approve' ? 'reject' : 'approve';
    expect((await decide({ ...body, decision: opposite }, address.origin)).status).toBe(409);
    const stateAfter = await (await fetch(statusUrl, { headers })).json();
    expect(stateAfter.status).toBe(outcome === 'approve' ? 'verified' : 'rejected');
    expect(stateAfter.executions).toEqual({
      truncated: false,
      entries: Array(outcome === 'approve' ? 4 : 2).fill('completed'),
    });
    expect(stateAfter).not.toHaveProperty('review');
    expect(
      (
        await fetch(`${address.origin}/api/workflow/artifact/${stateBefore.review.artifact}`, {
          headers,
        })
      ).status,
    ).toBe(404);
  } finally {
    lines.close();
    child.kill('SIGTERM');
    await pending;
  }
}

async function cancelInBrowser(state: string, policy: string) {
  const viewer = spawn(
    process.execPath,
    [cli, 'web', '--data-dir', state, '--policy', policy, '--allow-cancel'],
    { stdio: ['ignore', 'ignore', 'pipe'], env: guardEnv },
  );
  const exited = once(viewer, 'exit');
  const lines = createInterface({ input: viewer.stderr });
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    if (first.done || !first.value.startsWith('http://127.0.0.1:'))
      throw new Error('Inspector did not start');
    const address = new URL(first.value);
    const token = new URLSearchParams(address.hash.slice(1)).get('token')!;
    const headers = { 'x-adf-session-token': token };
    const response = await fetch(`${address.origin}/api/workflow/status`, { headers });
    expect((await response.json()).canCancel).toBe(true);
    const read = async () =>
      (await fetch(`${address.origin}/api/workspace/runs/current/history`, { headers })).json();
    expect(await read()).toMatchObject({
      phase: 'cancel_requested',
      canCancel: true,
      canResume: false,
      outputs: [],
    });
    const submit = (origin: string, body?: string) =>
      fetch(`${address.origin}/api/workflow/cancel`, {
        method: 'POST',
        headers: { ...headers, origin },
        ...(body === undefined ? {} : { body }),
      });
    expect((await submit('http://elsewhere.invalid')).status).toBe(403);
    expect((await submit(address.origin, '{"pid":1}')).status).toBe(400);
    const cancellation = await submit(address.origin);
    expect(cancellation.status).toBe(200);
    expect((await cancellation.json()).status).toBe('cancelled');
    expect(await read()).toMatchObject({
      phase: 'cancelled',
      canCancel: false,
      canResume: false,
      outputs: [],
    });
  } finally {
    lines.close();
    viewer.kill('SIGTERM');
    await exited;
  }
}

it('rejects previous run and service directories without claiming new work', () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-old-state-'));
  try {
    const config = join(root, 'host.json');
    writeFileSync(config, JSON.stringify({ trustedExecution: [] }));
    const registry = join(root, 'profiles.json');
    writeFileSync(registry, '{}');
    const run = join(root, 'run');
    mkdirSync(run, { mode: 0o700 });
    writeFileSync(join(run, 'native-owner.json'), '{}');
    const service = join(root, 'service');
    mkdirSync(service, { mode: 0o700 });
    const path = join(service, 'stdio-receipts.sqlite');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE native_task_receipts (id TEXT PRIMARY KEY)');
    db.close();
    const bytes = readFileSync(path);
    for (const args of [
      ['resume', '--data-dir', run, '--policy', config],
      ['serve-stdio', '--data-dir', service, '--registry', registry],
      ['web', '--data-dir', service, '--registry', registry, '--allow-run'],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], {
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/new state directory/);
    }
    expect(readdirSync(run)).toEqual(['native-owner.json']);
    expect(readdirSync(service)).toEqual(['stdio-receipts.sqlite']);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('runs the workflow host CLI without IR, approves or rejects the exact pending diagnosis', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-owner-cli-'));
  try {
    const path = join(root, 'template.yaml');
    const policy = join(root, 'policy.json');
    const executable = hostPython();
    const copy =
      'from pathlib import Path; import sys; Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())';
    const yaml = {
      template: 'bug-triage',
      input: { text: 'bad' },
      budget: { maxIterations: 2 },
      reproduce: { executable, args: ['-c', copy, '{{input.source}}', '{{output.reproduction}}'] },
      diagnose: {
        runner: 'shell-exec',
        command: {
          executable,
          args: ['-c', copy, '{{input.reproduction}}', '{{output.diagnosis}}'],
        },
      },
      fix: {
        runner: 'shell-exec',
        command: {
          executable,
          args: [
            '-c',
            'from pathlib import Path; import sys,time; time.sleep(1.5); Path(sys.argv[1]).write_text("fixed")',
            '{{output.candidate}}',
          ],
        },
      },
      verify: {
        executable,
        args: [
          '-c',
          'from pathlib import Path; import sys; sys.exit(Path(sys.argv[1]).read_text()!="fixed")',
          '{{input.candidate}}',
        ],
      },
    };
    writeFileSync(path, JSON.stringify(sampleConfig(yaml)));
    const slowPath = join(root, 'slow.yaml');
    const slow = structuredClone(yaml);
    slow.fix.command.args[1] = `from pathlib import Path; import subprocess,sys; child=subprocess.Popen([sys.executable,"-c",'from pathlib import Path; import time; Path("started").touch(); time.sleep(12)']); child.wait()`;
    writeFileSync(slowPath, JSON.stringify(sampleConfig(slow)));
    const nodes = [yaml, slow].flatMap(config =>
      Object.values(bugTriageExecutionNodes(config, new TemplateAssets({}))),
    );
    writeFileSync(
      policy,
      JSON.stringify({
        trustedExecution: nodes.map(node => ({
          runner: node.runner,
          nodeDigest: computeCanonicalDigest(node),
        })),
      }),
    );
    const registry = join(root, 'registry.json');
    writeFileSync(
      registry,
      JSON.stringify({
        triage: { config: path, policy },
        alternate: { config: path, policy },
      }),
    );
    const testScript = fileURLToPath(
      new URL('../../../clients/conformance/workflow_host.py', import.meta.url),
    );
    const python = spawnSync(
      executable,
      [testScript, process.execPath, cli, registry, join(root, 'service')],
      {
        encoding: 'utf8',
        timeout: 30000,
        env: guardEnv,
      },
    );
    expect(python.status, python.stderr).toBe(0);
    expect(JSON.parse(python.stdout)).toEqual({
      engine: 'langgraph',
      replayed: ['submit', 'decide'],
      runs: 1,
      attempts: 4,
      artifactVerified: true,
    });
    const run = (state: string, action: string, ...rest: string[]) =>
      spawnSync(process.execPath, [cli, action, '--data-dir', state, '--policy', policy, ...rest], {
        encoding: 'utf8',
        timeout: 20000,
        env: guardEnv,
      });
    const json = (result: ReturnType<typeof run>) => {
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    for (const outcome of ['approve', 'reject']) {
      const state = join(root, outcome);
      const seed = json(run(state, 'run', '--config', path));
      expect(seed.status).toBe('waiting_approval');
      expect(json(run(state, 'resume'))).toEqual(seed);
      const stale = run(state, 'decide', '--approval', 'old', '--outcome', outcome);
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain('Stale approval');
      const result = json(
        run(state, 'decide', '--approval', seed.approval.id, '--outcome', outcome),
      );
      expect(result.status).toBe(outcome === 'approve' ? 'verified' : 'rejected');
      expect(json(run(state, 'resume'))).toEqual(result);
      if (outcome === 'approve') {
        expect(new BlobStore(state).read(result.outputs[0].ref.digest).toString()).toBe('fixed');
        await checkBrowserEndpoint(state, policy, result.outputs[0].ref.digest);
      } else {
        const records = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
        try {
          expect(records.prepare('SELECT count(*) AS n FROM process_receipts').get()?.n).toBe(2);
        } finally {
          records.close();
        }
        expect(result.outputs ?? []).toEqual([]);
      }
    }
    for (const outcome of ['approve', 'reject']) {
      const state = join(root, `web-${outcome}`);
      const seed = json(run(state, 'run', '--config', path));
      await decideInBrowser(state, policy, seed.approval.id, outcome);
      const records = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
      try {
        expect(records.prepare('SELECT count(*) AS n FROM process_receipts').get()?.n).toBe(
          outcome === 'approve' ? 4 : 2,
        );
      } finally {
        records.close();
      }
    }
    const fenced = join(root, 'held-owner');
    json(run(fenced, 'run', '--config', path));
    const lock = FileLock.tryAcquire(join(fenced, 'host.lock'));
    expect(lock).toBeTruthy();
    try {
      expect(json(run(fenced, 'cancel')).status).toBe('cancel_needs_recovery');
    } finally {
      lock?.release();
    }
    expect(json(run(fenced, 'cancel')).status).toBe('cancelled');
    expect(run(fenced, 'resume').status).not.toBe(0);

    const stopState = join(root, 'stop-running');
    const toStop = json(run(stopState, 'run', '--config', slowPath));
    const child = spawn(
      process.execPath,
      [
        cli,
        'decide',
        '--data-dir',
        stopState,
        '--policy',
        policy,
        '--approval',
        toStop.approval.id,
        '--outcome',
        'approve',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], env: guardEnv },
    );
    let stopFixtureStderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stopFixtureStderr = (stopFixtureStderr + chunk).slice(-4096);
    });
    const stoppedOwner = once(child, 'exit');
    const db = new DatabaseSync(join(stopState, 'receipts.sqlite'), { readOnly: true });
    try {
      const launched = db.prepare(
        "SELECT workspace_path, pgid FROM process_receipts WHERE phase='launched'",
      );
      const deadline = performance.now() + 10_000;
      while (true) {
        const active = launched.get();
        if (
          typeof active?.workspace_path === 'string' &&
          existsSync(join(active.workspace_path, 'started'))
        )
          break;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `Cancellation fixture exited before its start marker (${child.exitCode ?? child.signalCode}): ${stopFixtureStderr}`,
          );
        }
        if (performance.now() >= deadline) {
          throw new Error(
            `Cancellation fixture did not publish its launched receipt and start marker (receipt present: ${Boolean(active)}): ${stopFixtureStderr}`,
          );
        }
        await delay(20);
      }
      // Simulate a cancellation caller crashing after the fence but before sending stop.
      const ownerApi = new URL('../../runtime/dist/host/index.js', import.meta.url);
      const fence = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `import { ReceiptStore } from ${JSON.stringify(ownerApi.href)};
         const rx = new ReceiptStore(process.argv[1]);
         rx.requestCancellation('workflow-run');
         process.kill(process.pid, 'SIGKILL');`,
        join(stopState, 'receipts.sqlite'),
      ]);
      expect(fence.signal).toBe('SIGKILL');
      expect(json(run(stopState, 'status')).status).toBe('cancel_requested');
      await cancelInBrowser(stopState, policy);
      const cancelled = json(run(stopState, 'status'));
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.executions.entries).toEqual(['stopped', 'completed', 'completed']);
      await stoppedOwner;
      expect(json(run(stopState, 'status'))).toEqual(cancelled);
      expect(json(run(stopState, 'cancel'))).toEqual(cancelled);
      expect(run(stopState, 'resume').stderr).toContain('fenced by cancellation');
      expect(db.prepare('SELECT count(*) AS n FROM process_receipts').get()?.n).toBe(3);
    } finally {
      db.close();
      await stoppedOwner;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
