import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import { TemplateAssets } from '../src/templates/assets.js';
import { bugTriageExecutionNodes } from '../src/templates/bug-triage.js';

const cli = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

it('[os-agent] binds each native Codex dispatch to a distinct owner approval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-native-codex-cli-'));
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
      diagnose: { runner: 'codex', executable, prompt: 'Read reproduction and write diagnosis.' },
      fix: { runner: 'codex', executable, prompt: 'Read diagnosis and write candidate.' },
      verify: shell(
        'from pathlib import Path; import sys; sys.exit(Path(sys.argv[1]).read_text()!="fixed")',
        ['{{input.candidate}}'],
      ),
    };
    const config = join(dir, 'config.yaml');
    const policy = join(dir, 'policy.json');
    writeFileSync(config, JSON.stringify(workflow));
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
      spawnSync(
        process.execPath,
        [cli, 'native', action, '--policy', policy, '--data-dir', state, ...args],
        { encoding: 'utf8', timeout: 15000 },
      );
    const checked = (state: string, action: string, ...args: string[]) => {
      const result = run(state, action, '--codex-executable', executable, ...args);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const decide = (state: string, id: string, outcome: string) =>
      checked(state, 'decide', '--approval', id, '--outcome', outcome);
    const countCodex = (state: string) => {
      const db = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
      try {
        return db
          .prepare("SELECT count(*) AS n FROM native_process_receipts WHERE runner_id='codex'")
          .get()?.n;
      } finally {
        db.close();
      }
    };
    const state = join(dir, 'accept');
    expect(run(state, 'run', '--config', config).status).not.toBe(0);
    const diagnosis = checked(state, 'run', '--config', config);
    expect(diagnosis.approval.value).toMatchObject({ kind: 'codex_execution', step: 'diagnose' });
    expect(countCodex(state)).toBe(0);
    expect(checked(state, 'resume')).toEqual(diagnosis);
    writeFileSync(executable, `${script}# modified\n`, { mode: 0o700 });
    expect(run(state, 'resume', '--codex-executable', executable).status).not.toBe(0);
    writeFileSync(executable, script, { mode: 0o700 });
    const review = decide(state, diagnosis.approval.id, 'approve');
    expect(countCodex(state)).toBe(1);
    expect(review.approval.value.diagnosis).toBeTruthy();
    const fix = decide(state, review.approval.id, 'approve');
    expect(fix.approval.value).toMatchObject({ kind: 'codex_execution', step: 'fix' });
    expect(countCodex(state)).toBe(1);
    const stale = run(
      state,
      'decide',
      '--codex-executable',
      executable,
      '--approval',
      diagnosis.approval.id,
      '--outcome',
      'approve',
    );
    expect(stale.stderr).toContain('Stale native approval');
    const result = decide(state, fix.approval.id, 'approve');
    expect(result.status).toBe('verified');
    expect(countCodex(state)).toBe(2);
    expect(checked(state, 'resume')).toEqual(result);

    const rejectState = join(dir, 'reject');
    const rejected = checked(rejectState, 'run', '--config', config);
    expect(decide(rejectState, rejected.approval.id, 'reject').status).toBe('rejected');
    expect(countCodex(rejectState)).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
