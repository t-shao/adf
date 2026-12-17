import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest } from '@adf/kernel';
import { BlobStore, hostPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import { TemplateAssets } from '../src/templates/assets.js';
import { bugTriageExecutionNodes } from '../src/templates/bug-triage.js';

const cli = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

it('runs the native owner CLI without IR, approves or rejects the exact pending diagnosis', () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-native-owner-cli-'));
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
            'from pathlib import Path; import sys; Path(sys.argv[1]).write_text("fixed")',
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
    writeFileSync(path, JSON.stringify(yaml));
    const nodes = bugTriageExecutionNodes(yaml, new TemplateAssets({}));
    writeFileSync(
      policy,
      JSON.stringify({
        trustedExecution: Object.values(nodes).map(node => ({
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
      new URL('../../../clients/conformance/native_owner.py', import.meta.url),
    );
    const python = spawnSync(
      executable,
      [testScript, process.execPath, cli, registry, join(root, 'service')],
      {
        encoding: 'utf8',
        timeout: 30000,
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
      spawnSync(
        process.execPath,
        [cli, 'native', action, '--data-dir', state, '--policy', policy, ...rest],
        { encoding: 'utf8', timeout: 20000 },
      );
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
      expect(stale.stderr).toContain('Stale native approval');
      const result = json(
        run(state, 'decide', '--approval', seed.approval.id, '--outcome', outcome),
      );
      expect(result.status).toBe(outcome === 'approve' ? 'verified' : 'rejected');
      expect(json(run(state, 'resume'))).toEqual(result);
      if (outcome === 'approve') {
        expect(new BlobStore(state).read(result.candidate.digest).toString()).toBe('fixed');
      } else {
        const records = new DatabaseSync(join(state, 'receipts.sqlite'), { readOnly: true });
        try {
          expect(
            records.prepare('SELECT count(*) AS n FROM native_process_receipts').get()?.n,
          ).toBe(2);
        } finally {
          records.close();
        }
        expect(result.candidate).toBeUndefined();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
