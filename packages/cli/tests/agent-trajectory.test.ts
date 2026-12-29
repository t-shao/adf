import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { readDevelopmentTrajectory } from '@adf/runtime/host';
import { expect, it } from 'vitest';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { withCliArchive, withRunArchive } from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { Workbench } from '../src/web/workbench.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';
import { agyTranscript } from './agy-fixture.js';
import { copy } from './memory-fixture.js';
import { sampleConfig, samples, workflows } from './sample-workflows.js';

function workflow(dir: string) {
  const codex = join(dir, 'codex');
  const agy = join(dir, 'agy');
  const diagnose = {
    runner: 'codex',
    executable: codex,
    prompt: 'Diagnose.',
    trajectory: 'development',
  };
  const fix = {
    runner: 'agy',
    executable: agy,
    prompt: 'Fix.',
    trajectory: 'development',
    browserLogin: true,
  };
  return {
    template: 'bug-triage',
    input: { text: 'bug' },
    budget: { maxIterations: 1 },
    reproduce: copy('source', 'reproduction'),
    diagnose,
    fix,
    verify: { executable: '/bin/test', args: ['-s', '{{input.candidate}}'] },
  };
}

it('rejects opt-in ambiguity and prevents AGY inheriting Codex capabilities', () => {
  const config = workflow(tmpdir());
  for (const change of [
    { runner: 'codex' },
    { browserLogin: false },
    { runner: 'codex', archiveSession: true },
    { trajectory: true },
    { trajectory: 'holdout' },
    { archiveSession: true },
    { inline: true },
    { permissions: 'read-only' },
    { memory: { topics: ['repair'] } },
  ]) {
    expect(() =>
      bugTriageExecutionNodes(
        { ...config, fix: { ...config.fix, ...change } },
        new TemplateAssets({}),
      ),
    ).toThrow();
  }
});

it('limits a persistent login to one explicit AGY role and binds the choice to its digest', () => {
  const config = workflow(tmpdir());
  const { browserLogin: _login, ...fix } = config.fix;
  const nodes = (value: object) =>
    bugTriageExecutionNodes({ ...config, fix: { ...fix, ...value } }, new TemplateAssets({}));
  const loginProfile = '11111111-1111-4111-8111-111111111111';
  const selected = nodes({ loginProfile });
  expect(selected.fix.config.loginProfile).toBe(loginProfile);
  expect(selected.fix.config).not.toHaveProperty('browserLogin');
  expect(selected.diagnose.config).not.toHaveProperty('loginProfile');
  expect(digest(selected.fix)).not.toBe(digest(nodes({}).fix));
  expect(digest(selected.fix)).not.toBe(
    digest(nodes({ loginProfile: '21111111-1111-4111-8111-111111111111' }).fix),
  );
  for (const invalid of [
    { loginProfile, runner: 'codex' },
    { loginProfile, browserLogin: true },
    { loginProfile: '../default' },
    { loginProfile: false },
    { loginProfile: '/tmp/agy' },
  ])
    expect(() => nodes(invalid)).toThrow();
});

it('[os-agent] reviews both runners separately and exposes neither stream through Inspector history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-archive-stream-'));
  try {
    const template = workflow(dir);
    const config = join(dir, 'config.json');
    const policy = join(dir, 'policy.json');
    const registry = join(dir, 'registry.json');
    const codex = template.diagnose.executable;
    const agy = template.fix.executable;
    writeFileSync(
      codex,
      `#!/bin/sh
if [ "$1" = --version ]; then echo 'codex-cli 0.174.0'; exit; fi
printf diagnosis > diagnosis
echo '{"type":"thread.started","thread_id":"one"}'
echo '{"type":"item.completed","item":{"type":"agent_message","id":"i","text":"local-marker"}}'
echo '{"type":"turn.completed","usage":{"output_tokens":1}}'
`,
      { mode: 0o700 },
    );
    writeFileSync(
      agy,
      `#!/bin/sh
if [ "$1" = --version ]; then echo '1.5.31'; exit; fi
if [ "$1" = login ] && [ "$#" = 1 ]; then touch "$HOME/fixture"; exit; fi
if [ "$1 $2" = "login --status" ]; then test -f "$HOME/fixture"; exit; fi
test -z "$CODEX_HOME$OPENAI_API_KEY$AGY_AUTH" || exit 13
test -s diagnosis || exit 14
printf candidate > candidate
${agyTranscript}
`,
      { mode: 0o700 },
    );
    const nodes = bugTriageExecutionNodes(template, new TemplateAssets({}));
    writeFileSync(config, JSON.stringify(sampleConfig(template)));
    writeFileSync(
      policy,
      JSON.stringify({
        allowDevelopmentTrajectories: true,
        debugCredentials: { codex: { OPENAI_API_KEY: 'synthetic' }, agy: { AGY_AUTH: 'browser' } },
        trustedExecution: Object.values(nodes).map(node => ({
          runner: node.runner,
          nodeDigest: digest(node),
        })),
      }),
    );
    const profile = {
      config,
      policy,
      runners: { codex: { executable: codex }, agy: { executable: agy } },
      task: { evidence: true },
    };
    writeFileSync(registry, JSON.stringify({ repair: profile }));
    const workspace = new Workspace(join(dir, 'state'), registry, true, workflows);
    const run = await workspace.write(writer => writer.submit('repair', 'key'));
    const { owner } = workspace.binding(run.runId);
    let status = run.status;
    for (const id of ['codex', null, 'agy']) {
      const gate = status.approval;
      if (!gate?.id) throw new Error('Missing approval');
      if (id)
        expect(gate.value).toMatchObject({
          kind: 'agent_execution',
          runner: { id, version: 1 },
          permissions: 'workspace-write',
          ...(id === 'agy' && { browserLogin: true }),
          trajectory: 'development',
          envelopeDigest: expect.any(String),
        });
      status = await executeWorkflowHost({
        ...owner,
        action: 'decide',
        approval: gate.id,
        decision: 'approve',
      });
    }
    expect(status.status).toBe('verified');
    const app = new Workbench(workspace, {
      run: false,
      decide: false,
      resume: false,
      cancel: false,
    });
    const handle = (await app.dashboard()).runs[0]!.id;
    const detail = await app.read(handle, true);
    expect(JSON.stringify(detail)).not.toContain('local-marker');
    const query = { workflows: samples, registry, dataDir: workspace.root, runId: run.runId };
    await expect(
      withCliArchive({ ...owner, runId: run.runId }, () => true, samples),
    ).rejects.toThrow();
    await withRunArchive(query, async archive => {
      const sources = [];
      for (const row of archive.attempts()) {
        const source = archive.trajectorySource(row.attemptId);
        if (source.status !== 'captured') continue;
        sources.push(source.evidence.runner.id);
        expect(source.raw.toString()).toContain('local-marker');
        expect(JSON.stringify(detail)).not.toContain(source.evidence.digest);
        await expect(app.artifact(handle, source.evidence.digest, 4096)).rejects.toThrow();
        const python = process.env.ADF_ATIF_PYTHON;
        if (python) {
          const view = readDevelopmentTrajectory(archive, row.attemptId, { python });
          if (view.status !== 'available') throw new Error(view.status);
          const rows = view.atif
            .toString()
            .trimEnd()
            .split('\n')
            .map(line => JSON.parse(line));
          expect(rows[0].meta.schema_version).toBe('ATIF-v2.0');
          expect(rows.find(record => record.type === 'trajectory').trajectory.agent.role).toBe(
            source.evidence.role,
          );
          expect(
            rows.filter(record => record.type === 'step').map(record => record.step.source),
          ).toEqual(['user', 'agent']);
        }
      }
      expect(sources).toEqual(['codex', 'agy']);
    });
    writeFileSync(registry, JSON.stringify({ repair: { ...profile, task: {} } }));
    await expect(withRunArchive(query, () => true)).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
