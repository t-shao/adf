import {
  appendFileSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { withRunArchive } from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { Workbench } from '../src/web/workbench.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';
import { fixture, topics } from './memory-fixture.js';
import { sampleConfig, samples, workflows } from './sample-workflows.js';

it('[os-agent] links repair evidence to the verified round and freezes authorized originals for the next fix only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-archive-repair-'));
  try {
    const { config, options, policy, workflow } = fixture(root);
    const sources = ['diagnosis', 'reproduction', 'candidate', 'regression'];
    const template = {
      ...workflow,
      fix: { ...workflow.fix, memory: { topics, sources }, archiveSession: true },
      verify: {
        executable: hostPython(),
        args: [
          '-I',
          '-c',
          `from pathlib import Path
import sys
passed = Path(sys.argv[1]).read_text() == 'fixed'
Path(sys.argv[2]).write_text('OK' if passed else 'Counterexample: aé')
sys.exit(0 if passed else 1)`,
          '{{input.candidate}}',
          '{{output.regression}}',
        ],
        regression: true,
      },
    };
    const nodes = bugTriageExecutionNodes(template, new TemplateAssets({}));
    writeFileSync(config, JSON.stringify(sampleConfig(template)));
    writeFileSync(
      options.policyPath,
      JSON.stringify({
        ...policy,
        trustedExecution: Object.values(nodes).map(node => ({
          runner: node.runner,
          nodeDigest: digest(node),
        })),
        memory: {
          ...policy.memory,
          sources: [
            { workflow: 'bug-triage', role: 'fix', ports: sources, includeCounterexample: true },
          ],
        },
      }),
    );
    writeFileSync(
      workflow.fix.executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
if test -f diagnosis; then
  case "$*" in *"--json"*) : ;; *) exit 11 ;; esac
  "${hostPython()}" -I - "$@" <<'PY'
import json, sys
from pathlib import Path
from urllib.request import Request, urlopen
config = next((arg for arg in sys.argv if arg.startswith('mcp_servers.memory=')),None)
if config:
    assert 'Counterexample: aé' not in str(sys.argv)
    url = config.split('"')[1]
    message = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name='recall',arguments=dict(id='M1.R3')))
    request = Request(url, data=json.dumps(message).encode(),headers={'Content-Type':'application/json'})
    with urlopen(request,timeout=5) as response:
        body = json.loads(json.load(response)['result']['content'][0]['text'])
        assert body['text']=='Counterexample: aé' and body['port']=='regression'
Path('candidate').write_text('fixed' if config else 'patch')
PY
  test -s candidate || exit 12
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"Checking the token."}}'
  echo '{"type":"item.completed","item":{"type":"reasoning","text":"secret-trace-marker"}}'
  echo '{"type":"item.completed","item":{"type":"command_execution","command":"secret-trace-marker","exit_code":0,"aggregated_output":"secret-trace-marker"}}'
  echo '{"type":"item.completed","item":{"type":"mcp_tool_call","status":"completed","arguments":"secret-trace-marker"}}'
  echo '{"type":"turn.completed"}'
  /usr/bin/printf '%270000s' ''
else
  printf explanation > diagnosis
fi
`,
    );
    const registry = join(root, 'registry.json');
    writeFileSync(
      registry,
      JSON.stringify({
        repair: {
          config,
          policy: options.policyPath,
          runners: options.runners,
          task: { evidence: true },
        },
      }),
    );
    const workspace = new Workspace(join(root, 'state'), registry, true, workflows);
    const submit = (key: string) => workspace.write(writer => writer.submit('repair', key));
    const complete = async (run: Awaited<ReturnType<typeof submit>>) => {
      const { owner } = workspace.binding(run.runId);
      let status = run.status;
      for (const role of ['diagnose', 'review', 'fix']) {
        if (!status.approval?.id) throw new Error('Missing approval');
        if (role === 'fix') {
          expect(status.approval.value).toMatchObject({ archiveSession: true });
        }
        status = await executeWorkflowHost({
          ...owner,
          action: 'decide',
          approval: status.approval.id,
          decision: 'approve',
        });
      }
      return { status, owner };
    };
    const { owner, status } = await complete(await submit('first'));
    expect(status.status).toBe('rejected');
    const grants = { run: false, decide: false, cancel: false, resume: false };
    const app = new Workbench(workspace, { ...grants, memory: true });
    const first = (await app.dashboard()).runs[0]!.id;
    const detail = await app.read(first, true);
    expect(detail.history?.rounds).toMatchObject([
      { round: 1, verdict: 'failed', attachment: expect.any(String) },
    ]);
    expect(detail.history?.rounds?.[0]).not.toHaveProperty('report');
    expect(detail.history?.rounds?.[0]?.session?.partial).toBe(true);
    expect(detail.history?.rounds?.[0]?.session?.events).toEqual([
      { kind: 'message', text: 'Checking the token.' },
      { kind: 'command', exitCode: 0 },
      { kind: 'tool', succeeded: true },
    ]);
    for (const file of globSync(
      [
        'workspaces/**/.adf-stdout',
        'workspaces/**/.adf-supervisor-result.json',
        'blobs/sha256/*/*',
      ],
      { cwd: owner.dataDir },
    )) {
      expect(readFileSync(join(owner.dataDir, file), 'utf8')).not.toContain('secret-trace-marker');
    }
    expect(JSON.stringify(detail)).not.toContain('secret-trace-marker');
    expect(JSON.stringify(detail)).not.toContain('producerAttemptId');
    const initial = await app.learning({ run: first });
    const scope = initial.options.find(choice => choice.role === 'fix')!.id;
    const record = await app.learning({ run: first, scope });
    if (!('records' in record)) throw new Error('Missing repair feedback');
    expect(record.records).toMatchObject([
      {
        evidence: { round: 1, passed: false },
        materialPorts: ['candidate', 'diagnosis', 'regression', 'reproduction'],
      },
    ]);
    expect(JSON.stringify(record)).not.toContain('Counterexample');
    expect(JSON.stringify(record)).not.toContain('attempt-');
    const second = await submit('second');
    const next = (await app.dashboard()).runs.find(row => row.id !== first)!.id;
    const page = await app.learning({ run: next, scope });
    if (!('history' in page)) throw new Error('Missing repair catalog');
    expect(JSON.stringify(page)).not.toContain('Checking the token.');
    expect(page.history?.entries[0]?.materials).toEqual([
      { id: 'M1.R1', port: 'candidate', text: 'patch', reads: 0 },
      { id: 'M1.R2', port: 'diagnosis', text: 'explanation', reads: 0 },
      {
        id: 'M1.R3',
        port: 'regression',
        text: 'Counterexample: aé',
        counterexample: 'aé',
        reads: 0,
      },
      { id: 'M1.R4', port: 'reproduction', text: 'broken', reads: 0 },
    ]);
    expect(page.history?.entries[0]?.sources[0]?.evidence?.round).toBe(1);
    expect(
      JSON.stringify(
        await app.learning({
          run: next,
          scope: initial.options.find(choice => choice.role === 'diagnose')!.id,
        }),
      ),
    ).not.toContain('Counterexample');
    const limited = new Workbench(workspace, grants);
    expect(JSON.stringify(await limited.read(next, true))).not.toContain('Counterexample');
    expect(() => limited.learning({ run: next, scope })).toThrow();
    const result = await complete(second);
    const delivered = await app.read(next, true);
    const regression = delivered.history!.rounds![0]!.attachment!;
    expect(delivered.outputs.map(output => output.kind)).toStrictEqual(['candidate']);
    expect((await app.artifact(next, regression, 1024)).toString()).toBe('OK');
    expect(result.status.status).toBe('verified');
    const request = { workflows: samples, registry, dataDir: workspace.root, runId: second.runId };
    const verification = await withRunArchive(request, async (archive, run) => {
      expect(run.workflow).toBe('bug-triage');
      expect(run.task.profile).toBe('repair');
      expect(run.memory?.runId).toBe(result.status.memory?.runId);
      const steps = archive.attempts();
      expect(steps.map(row => archive.context(row.attemptId)?.role)).toEqual([
        'reproduce',
        'diagnose',
        'fix',
        'verify',
      ]);
      const fix = archive.attempt(steps[2]!.attemptId);
      expect(archive.session(fix.attemptId)?.partial).toBe(true);
      expect(archive.trajectorySource(fix.attemptId)).toEqual({ status: 'not_captured' });
      const check = archive.attempt(steps[3]!.attemptId);
      expect(archive.consumed(check.attemptId, fix.output('candidate'))).toBe(true);
      expect(archive.context(fix.attemptId)?.inputs.adfMemory?.digest).toBe(
        run.memory?.snapshots.fix,
      );
      return archive.open(check.ref('regression'), 100).toString();
    });
    expect(verification).toBe('OK');
    await expect(withRunArchive({ ...request, runId: '../other' }, () => true)).rejects.toThrow();
    const checked = await app.learning({ run: next, scope });
    if (!('history' in checked)) throw new Error('Missing repair evidence');
    expect(checked.history).toMatchObject({
      partial: false,
      entries: [{ reads: 1, readRounds: [1] }],
    });
    expect(checked.history?.entries[0]?.materials[2]?.reads).toBe(1);
    expect(checked.records[0]?.evidence).toMatchObject({ round: 1, passed: true, delivered: true });
    const editor = new Workbench(workspace, { ...grants, memory: true, feedback: true });
    await editor.feedback({
      action: 'correct',
      scope,
      id: record.records[0]!.id,
      text: 'The counterexample is version-specific.',
    });
    const updated = await app.learning({ scope });
    if (!('records' in updated)) throw new Error('Missing correction');
    expect(updated.records.find(row => row.kind === 'correction')).toMatchObject({
      origin: first,
      evidence: { round: 1 },
    });
    expect(JSON.stringify(updated)).not.toContain('Counterexample: aé');
    const corrected = updated.records.find(row => row.kind === 'correction')!;
    await editor.feedback({
      action: 'correct',
      id: corrected.id,
      scope,
      text: 'Only apply this to the older release.',
    });
    const revised = await app.learning({ scope });
    if (!('records' in revised)) throw new Error('Missing revision');
    expect(revised.records.find(row => row.kind === 'correction')).toMatchObject({
      previous: corrected.summary,
      origin: first,
      evidence: { round: 1 },
    });
    expect(await app.learning({ run: next, scope })).toEqual(checked);
    const log = join(result.owner.dataDir, 'memory-recall.jsonl');
    const receipt = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .find(row => row.event === 'recall');
    expect(receipt.id).toBe('M1.R3');
    appendFileSync(log, `${JSON.stringify({ ...receipt, response: digest('wrong response') })}\n`);
    expect((await app.read(next, true)).memory).toMatchObject({
      partial: true,
      roles: expect.arrayContaining([expect.objectContaining({ role: 'fix', reads: 1 })]),
    });
    expect(await app.learning({ run: next, scope })).toMatchObject({
      history: { partial: true, entries: [{ reads: 1 }] },
    });
    // The workbench remains open while the owner narrows the authorized sources.
    const reduced = { ...template.fix, memory: { topics, sources: ['candidate'] } };
    writeFileSync(config, JSON.stringify(sampleConfig({ ...template, fix: reduced })));
    const updatedScope = (await app.learning({})).options.find(choice => choice.role === 'fix')!.id;
    await expect(app.learning({ run: next, scope: updatedScope })).rejects.toThrow();
    writeFileSync(config, JSON.stringify(sampleConfig(template)));
    const withdrawn = JSON.parse(readFileSync(registry, 'utf8'));
    delete withdrawn.repair.task.evidence;
    writeFileSync(registry, JSON.stringify(withdrawn));
    expect((await app.read(next, true)).history?.rounds).toBeUndefined();
    await expect(app.artifact(next, regression, 1024)).rejects.toThrow();
    expect((await app.artifact(next, delivered.outputs[0]!.digest, 1024)).toString()).toBe('fixed');
    expect((await app.read(first, true)).history?.rounds).toBeUndefined();
    await expect(
      app.artifact(first, detail.history!.rounds![0]!.attachment!, 1024),
    ).rejects.toThrow();
    let projected = false;
    await expect(
      withRunArchive(request, () => {
        projected = true;
      }),
    ).rejects.toThrow();
    expect(projected).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
