import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { taskNode, withGuidance } from '@adf/runtime/host';
import { expect, it } from 'vitest';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { TemplateAssets } from '../src/templates/assets.js';
import { generatorNode } from '../src/templates/workflow.js';
import { parseRunnerFlags } from '../src/workflow-cli.js';
import { runnerBindings } from '../src/workflow-definition.js';
import { sampleConfig } from './sample-workflows.js';

const cli = fileURLToPath(new URL('../../../examples/bug-triage/host.mjs', import.meta.url));

it('keeps inline mode read-only and includes all generation inputs before the guidance port', () => {
  const generate = (options: Record<string, unknown>) =>
    generatorNode(
      { runner: 'codex', prompt: 'Improve', strategy: true, inline: true, ...options },
      'generate',
      'baseline',
      'candidate',
      new TemplateAssets({}),
      { incumbent: { kind: 'file', required: false } },
    );
  const node = generate({});
  expect(withGuidance(node).config).toMatchObject({
    inline: true,
    sandbox: 'read-only',
    stdinInputs: ['baseline', 'incumbent', 'adfGuidance'],
    outputSpecs: {
      candidate: { fromLastMessage: true },
      strategy: { fromLastMessage: true },
    },
  });
  expect(node.config.inputFiles).toBeUndefined();
  expect(() => withGuidance(withGuidance(node))).toThrow(/unused guidance/);
  expect(() => generate({ permissions: 'workspace-write' })).toThrow(/read-only Codex/);
  expect(() => generate({ inline: 'true' })).toThrow(/boolean/);
  const files = {
    source: { roles: ['generate'], kind: 'text', entry: true, mode: 'snapshot' },
  } as const;
  expect(() => taskNode(node, 'generate', files)).toThrow(/mount/);
  expect(taskNode(node, 'evaluate', files)).toBe(node);
});

async function approveInInspector(state: string, executable: string, policy: string, gate: string) {
  const viewer = spawn(
    process.execPath,
    [
      cli,
      'web',
      '--data-dir',
      state,
      '--policy',
      policy,
      '--runner-executable',
      `codex=${executable}`,
      '--allow-decisions',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const exited = once(viewer, 'exit');
  const lines = createInterface({ input: viewer.stderr });
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    if (first.done || !first.value.startsWith('http://127.0.0.1:'))
      throw new Error('Inspector did not start');
    const address = new URL(first.value);
    const token = new URLSearchParams(address.hash.slice(1)).get('token')!;
    const headers = { 'x-adf-session-token': token, 'content-type': 'application/json' };
    const read = await fetch(`${address.origin}/api/workflow/status`, { headers });
    const snapshot = await read.json();
    expect(snapshot.review).toEqual({
      approval: gate,
      agent: {
        runner: { id: 'codex', version: 1 },
        step: 'diagnose',
        model: 'codex default',
        permissions: 'workspace-write',
        inputs: ['reproduction'],
        prompt: 'Read reproduction and write diagnosis.',
        memories: ['Use only the fixture input.'],
      },
    });
    const submit = (origin: string) =>
      fetch(`${address.origin}/api/workflow/decide`, {
        method: 'POST',
        headers: { ...headers, origin },
        body: JSON.stringify({ approval: gate, decision: 'approve' }),
      });
    expect((await submit('http://elsewhere.invalid')).status).toBe(403);
    expect((await submit(address.origin)).status).toBe(200);
    expect((await submit(address.origin)).status).toBe(409);
  } finally {
    lines.close();
    viewer.kill('SIGTERM');
    await exited;
  }
}

it('[os-agent] binds each Codex dispatch across CLI, Inspector and stdio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-codex-cli-'));
  try {
    const executable = join(dir, 'codex-fixture');
    const auth = join(dir, 'auth');
    mkdirSync(auth, { mode: 0o700 });
    writeFileSync(join(auth, 'auth.json'), 'fixture', { mode: 0o600 });
    const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
test "$(cat "$CODEX_HOME/auth.json")" = fixture || exit 1
test -z "$OPENAI_API_KEY" || exit 2
if test -f diagnosis; then printf fixed > candidate; else printf diagnosis > diagnosis; fi
`;
    writeFileSync(executable, script, { mode: 0o700 });
    const python = hostPython();
    const shell = (code: string, args: string[]) => ({
      executable: python,
      args: ['-c', code, ...args],
    });
    const workflow = {
      template: 'bug-triage',
      input: { text: 'repro' },
      budget: { maxIterations: 1 },
      reproduce: shell(
        'from pathlib import Path; import sys; Path(sys.argv[1]).write_text("bad")',
        ['{{output.reproduction}}'],
      ),
      diagnose: {
        runner: 'codex',
        executable,
        prompt: 'Read reproduction and write diagnosis.',
        memories: ['Use only the fixture input.'],
      },
      fix: { runner: 'codex', executable, prompt: 'Read diagnosis and write candidate.' },
      verify: shell(
        'from pathlib import Path; import sys; sys.exit(Path(sys.argv[1]).read_text()!="fixed")',
        ['{{input.candidate}}'],
      ),
    };
    const config = join(dir, 'config.yaml');
    const policy = join(dir, 'policy.json');
    writeFileSync(config, JSON.stringify(sampleConfig(workflow)));
    const nodes = bugTriageExecutionNodes(workflow, new TemplateAssets({}));
    writeFileSync(
      policy,
      JSON.stringify({
        trustedExecution: Object.values(nodes).map(node => ({
          runner: node.runner,
          nodeDigest: computeCanonicalDigest(node),
        })),
        debugCredentials: { codex: { CODEX_HOME: auth } },
      }),
      { mode: 0o600 },
    );

    const run = (state: string, action: string, ...args: string[]) =>
      spawnSync(process.execPath, [cli, action, '--policy', policy, '--data-dir', state, ...args], {
        encoding: 'utf8',
        timeout: 15000,
      });
    const checked = (state: string, action: string, ...args: string[]) => {
      const result = run(state, action, '--runner-executable', `codex=${executable}`, ...args);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const decide = (state: string, id: string, outcome: string) =>
      checked(state, 'decide', '--approval', id, '--outcome', outcome);
    const countCodex = (state: string) => {
      const db = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
      try {
        return db
          .prepare("SELECT count(*) AS n FROM process_receipts WHERE runner_id='codex'")
          .get()?.n;
      } finally {
        db.close();
      }
    };
    const state = join(dir, 'accept');
    expect(run(state, 'run', '--config', config).status).not.toBe(0);
    const diagnosis = checked(state, 'run', '--config', config);
    expect(diagnosis.approval.value).toMatchObject({
      kind: 'agent_execution',
      runner: { id: 'codex', version: 1 },
      step: 'diagnose',
      envelopeDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(countCodex(state)).toBe(0);
    expect(checked(state, 'resume')).toEqual(diagnosis);
    writeFileSync(executable, `${script}# modified\n`, { mode: 0o700 });
    expect(run(state, 'resume', '--runner-executable', `codex=${executable}`).status).not.toBe(0);
    writeFileSync(executable, script, { mode: 0o700 });
    await approveInInspector(state, executable, policy, diagnosis.approval.id);
    const review = checked(state, 'status');
    expect(countCodex(state)).toBe(1);
    const db = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
    try {
      expect(
        db.prepare("SELECT envelope_digest FROM process_receipts WHERE runner_id='codex'").get()
          ?.envelope_digest,
      ).toBe(diagnosis.approval.value.envelopeDigest);
    } finally {
      db.close();
    }
    expect(review.approval.artifact).toBeTruthy();
    const fix = decide(state, review.approval.id, 'approve');
    expect(fix.approval.value).toMatchObject({
      kind: 'agent_execution',
      runner: { id: 'codex', version: 1 },
      step: 'fix',
    });
    expect(countCodex(state)).toBe(1);
    const stale = run(
      state,
      'decide',
      '--runner-executable',
      `codex=${executable}`,
      '--approval',
      diagnosis.approval.id,
      '--outcome',
      'approve',
    );
    expect(stale.stderr).toContain('Stale approval');
    const result = decide(state, fix.approval.id, 'approve');
    expect(result.status).toBe('verified');
    expect(countCodex(state)).toBe(2);
    expect(checked(state, 'resume')).toEqual(result);

    const rejectState = join(dir, 'reject');
    const rejected = checked(rejectState, 'run', '--config', config);
    expect(decide(rejectState, rejected.approval.id, 'reject').status).toBe('rejected');
    expect(countCodex(rejectState)).toBe(0);
    const registry = join(dir, 'profiles.json');
    const service = join(dir, 'service');
    writeFileSync(
      registry,
      JSON.stringify({ triage: { config, policy, runners: { codex: { executable } } } }),
    );
    const client = fileURLToPath(
      new URL('../../../clients/conformance/workflow_codex.py', import.meta.url),
    );
    const rpc = spawnSync(python, [client, process.execPath, cli, registry, service], {
      encoding: 'utf8',
      timeout: 20000,
    });
    expect(rpc.status, rpc.stderr).toBe(0);
    const receipt = JSON.parse(rpc.stdout);
    expect(receipt.approved).toBe(true);
    expect(countCodex(join(service, 'runs', receipt.runId))).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

it('rejects invalid, duplicate and unadmitted runner grants before touching state', () => {
  expect(parseRunnerFlags(['codex=/path/with=sign'])).toEqual({
    codex: { executable: '/path/with=sign' },
  });
  expect(() => parseRunnerFlags(['codex'])).toThrow(/ID=/);
  expect(parseRunnerFlags(['agy=/fixture'])).toEqual({ agy: { executable: '/fixture' } });
  expect(() => parseRunnerFlags(['other=/fixture'])).toThrow(/Unsupported/);
  expect(() => parseRunnerFlags(['codex=/a', 'codex=/b'])).toThrow(/Duplicate/);
  expect(() => runnerBindings(parseRunnerFlags(['codex=relative']))).toThrow(/absolute/);
});
