import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { hostPython } from '@adf/runtime';
import { expect, it, onTestFinished } from 'vitest';
import { handle } from '../src/analysis/catalog.js';
import { baseView } from '../src/analysis/model.js';
import { forkRequest } from '../src/exploration.js';
import { ownerTask, submission } from '../src/task-request.js';
import { Workbench } from '../src/web/workbench.js';
import { taskDefinition } from '../src/workflow-definition.js';
import { executeWorkflowHost, suggestWorkflow, WorkflowInspector } from '../src/workflow-host.js';
import { ownerProfiles, Workspace } from '../src/workspace.js';
import { sampleConfig, workflows } from './sample-workflows.js';

const cli = fileURLToPath(new URL('../../../examples/autonomous-runs/host.mjs', import.meta.url));
const demo = fileURLToPath(new URL('../../../examples/autonomous-runs/run.py', import.meta.url));

it('preserves only reproducible counterexamples in the example verifiers', () => {
  const checks = fileURLToPath(
    new URL('../../../examples/test_counterexamples.py', import.meta.url),
  );
  execFileSync(hostPython(), ['-I', checks], { stdio: 'pipe' });
});

function directory() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-submission-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function repairProfile(automatic = true, guided = false) {
  const root = directory();
  const registry = join(root, 'registry.json');
  const policy = join(root, 'policy.json');
  const config = join(root, 'repair.json');
  const executable = join(root, 'codex');
  const dataDir = join(root, 'state');
  const resource = join(root, 'inputs');
  mkdirSync(resource);
  writeFileSync(join(resource, 'spec'), 'case-1');
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
if test -f diagnosis; then
  ${guided ? 'printf "Changed only the output" > codex-last-message.txt' : ''}
  test ! -e task/spec || exit 22
  ${guided ? 'case "$(cat)" in *smaller*diff*) printf "guided" > candidate ;; *) exit 23 ;; esac' : 'cat reproduction > candidate'}
else
  test "$(cat task/spec)" = case-1 || exit 21
  cat reproduction > diagnosis
fi
`;
  writeFileSync(executable, script, { mode: 0o700 });
  const agent = { runner: 'codex', executable, prompt: 'Use the supplied files.' };
  writeFileSync(
    config,
    JSON.stringify(
      sampleConfig({
        template: 'bug-triage',
        budget: { maxIterations: 3 },
        reproduce: { executable: '/bin/cp', args: ['{{input.source}}', '{{output.reproduction}}'] },
        diagnose: agent,
        fix: guided ? { ...agent, strategy: true } : agent,
        verify: { executable: '/bin/test', args: ['-s', '{{input.candidate}}'] },
      }),
    ),
  );
  const profile = {
    config,
    policy,
    runners: { codex: { executable } },
    task: {
      inputs: {
        source: { kind: 'text', entry: true },
        spec: {
          kind: 'file',
          mode: guided ? 'snapshot' : 'reference',
          root: 'inputs',
          roles: ['diagnose'],
        },
        options: { kind: 'json', roles: ['fix'] },
      },
      autonomous: automatic ? ['diagnose', 'fix'] : [],
      ...(guided ? { guidance: ['fix', 'diagnose'], evidence: true } : {}),
    },
  };
  const register = (authorization?: string) =>
    writeFileSync(
      registry,
      JSON.stringify({
        repair: { ...profile, task: { ...profile.task, authorization } },
      }),
    );
  register();
  writeFileSync(policy, JSON.stringify({ trustedExecution: [] }));
  function describe() {
    const owner = ownerProfiles(registry).get('repair')!;
    return taskDefinition({ workflows, ...owner, task: owner.task! }).description;
  }
  writeFileSync(
    policy,
    JSON.stringify({
      trustedExecution: describe().trustedExecution,
      debugCredentials: { codex: { OPENAI_API_KEY: 'synthetic-noncredential' } },
    }),
  );
  const { revision } = describe();
  if (automatic) register(revision);
  const state = new Workspace(dataDir, registry, true, workflows);
  const task = {
    inputs: { source: 'fixed', spec: { path: 'spec' }, options: { retry: true } },
    budget: { rounds: 1 },
    metadata: { team: 'language', area: { library: 'parse' } },
  };
  const submit = (key: string, request = task) =>
    state.write(writer => writer.submit('repair', key, { task: request }));
  return {
    state,
    register,
    revision,
    task,
    submit,
    registry,
    dataDir,
    executable,
    config,
    resource,
    script,
  };
}

it('rejects unknown inputs, raw executable fields, excess budget and changed code before creating an observable run', async () => {
  const { state, submit, task, register, executable, script, config } = repairProfile();
  expect(() =>
    submission({ profile: 'repair', idempotencyKey: 'same', autonomous: ['fix'] }),
  ).toThrow();
  expect(() => submission({ profile: 'repair', idempotencyKey: 'same', metadata: null })).toThrow();
  expect(() =>
    ownerTask('repair', '/', {
      inputs: { source: { kind: 'file', mode: 'reference', entry: true } },
    }),
  ).toThrow();
  await expect(submit('same', { ...task, budget: { rounds: 4 } })).rejects.toThrow(/budget/);
  const tampered = { ...task.inputs, executable };
  await expect(submit('same', { ...task, inputs: tampered })).rejects.toThrow(/input/);
  writeFileSync(executable, `${script}\n`);
  await expect(submit('same')).rejects.toThrow(/exact owner grant/);
  writeFileSync(executable, script);
  writeFileSync(
    config,
    readFileSync(config, 'utf8').replace('Use the supplied files.', 'Modified prompt'),
  );
  await expect(submit('same')).rejects.toThrow(/exact owner grant/);
  register('a'.repeat(64));
  expect(state.runs()).toEqual([]);
});

it('[os-agent] preauthorizes only the declared roles, preserves diagnosis review and stops on revocation', async () => {
  const { state, submit, task, register, revision, resource } = repairProfile();
  const first = await submit('case-1');
  const { status, runId } = first;
  expect(status).toMatchObject({
    status: 'waiting_approval',
    approval: { artifact: { digest: expect.any(String) } },
    task: { metadata: task.metadata, reproducible: false, autonomous: ['diagnose', 'fix'] },
    delivery: { state: 'running' },
  });
  expect(JSON.stringify(status)).not.toContain(resource);
  const approval = status.approval?.id;
  if (!approval) throw new Error('Missing diagnosis review');
  rmSync(resource, { recursive: true });
  expect(await submit('case-1')).toEqual(first);
  await expect(submit('case-1', { ...task, budget: { rounds: 2 } })).rejects.toThrow(
    /idempotency_conflict/,
  );
  register();
  const decide = () => state.write(writer => writer.decide(runId, approval, 'approve', 'sign-off'));
  await expect(decide()).rejects.toThrow(/exact owner grant/);
  register(revision);
  expect(await decide()).toMatchObject({
    status: 'verified',
    delivery: { state: 'delivered', usage: { rounds: 1 } },
  });
  const { owner } = state.binding(runId);
  const historical = await new WorkflowInspector().read(owner, true);
  expect(historical.inspection.history?.rounds).toBeUndefined();
  const marker = join(owner.dataDir, 'workflow-manifest.json');
  const altered = JSON.parse(readFileSync(marker, 'utf8'));
  delete altered.task;
  writeFileSync(marker, JSON.stringify(altered));
  await expect(executeWorkflowHost({ ...owner, action: 'resume' })).rejects.toThrow(/manifest/);
}, 30000);

it('[os-agent] does not upgrade an ordinary approval profile, and changed inputs cannot enter the approved envelope', async () => {
  const { submit, state, resource } = repairProfile(false);
  const { runId, status } = await submit('case-2');
  expect(status.approval?.value).toMatchObject({ kind: 'agent_execution', step: 'diagnose' });
  const approval = status.approval!.id!;
  writeFileSync(join(resource, 'spec'), 'changed');
  await expect(
    state.write(writer => writer.decide(runId, approval, 'approve', 'decision')),
  ).rejects.toThrow();
  const current = await executeWorkflowHost({ ...state.binding(runId).owner, action: 'status' });
  expect(current.status).not.toBe('verified');
}, 30000);

it('[os-agent] repairs a tokenizer after review, keeps failures and counts guidance against autonomy', async () => {
  const root = directory();
  const repairCheck = fileURLToPath(
    new URL('../../../clients/conformance/repair_runs.py', import.meta.url),
  );
  const [results, analysis] = JSON.parse(
    execFileSync(hostPython(), ['-I', repairCheck, root], {
      encoding: 'utf8',
      timeout: 40000,
    }),
  );
  const fixed = '[A-Za-z][A-Za-z0-9_]*';
  expect(results).toStrictEqual([
    ['verified', ['failed', 'passed'], fixed],
    ['rejected', ['failed'], null],
    ['verified', ['passed'], fixed],
  ]);
  expect(analysis).toMatchObject({
    tasks: 3,
    groups: [{ completed: 3, autonomous: 1, delivered: 2, guided: 1 }],
  });
}, 45000);

it('[os-candidate] runs two inputs through the Python client and uses the CLI to replay or reject an invalid candidate', async () => {
  const root = directory();
  const dir = join(root, 'demo');
  const { results, explorations, analysis, summary } = JSON.parse(
    execFileSync(hostPython(), [demo, '--directory', dir, '--explore', '--compare'], {
      encoding: 'utf8',
      timeout: 45000,
    }),
  );
  expect(summary).toMatchObject({ tasks: 2, deliveredTasks: 2, runs: 5, visible: 3 });
  const existing = readFileSync(join(dir, 'registry.json'));
  const reopen = spawnSync(hostPython(), [demo, '--demo', '--directory', dir], {
    encoding: 'utf8',
    timeout: 5000,
  });
  expect(reopen.status).toBe(2);
  expect(reopen.stderr).toContain('请选择新目录');
  expect(readFileSync(join(dir, 'registry.json'))).toEqual(existing);
  expect(explorations).toMatchObject([
    { mode: 'artifact', start: 'x 3 4 + + 1 *', metrics: { instructions: 5, baseline: 9 } },
  ]);
  expect(results).toMatchObject([
    { case: 'offset', result: 'x 7 +', metrics: { instructions: 3, reduction: 66.67 } },
    { case: 'scale', result: 'x 8 *', metrics: { instructions: 3, reduction: 57.14 } },
  ]);
  const request = join(dir, 'request.json');
  const submit = (source: string, key: string) => {
    writeFileSync(
      request,
      JSON.stringify({
        profile: 'bytecode',
        idempotencyKey: key,
        inputs: { source },
        metadata: { suite: 'u8', wave: 'v1', case_id: 'scale' },
        budget: { rounds: 2 },
      }),
    );
    return JSON.parse(
      execFileSync(
        process.execPath,
        [
          cli,
          'submit',
          '--data-dir',
          join(dir, 'state'),
          '--registry',
          join(dir, 'registry.json'),
          '--request',
          request,
        ],
        { encoding: 'utf8' },
      ),
    );
  };
  expect(submit('x 1 * 2 4 * *', 'u8.v1.scale')).toMatchObject({
    runId: results[1].runId,
    status: {
      status: 'verified',
      delivery: { state: 'delivered', usage: { rounds: 2 }, metrics: { instructions: 3 } },
    },
  });
  const rejected = submit('bad', 'invalid-example');
  expect(rejected.status).toMatchObject({
    status: 'no_valid_candidate',
    delivery: { state: 'failed', usage: { rounds: 2 } },
  });
  expect(rejected.status.outputs ?? []).toEqual([]);
  const workspace = new Workspace(join(dir, 'state'), join(dir, 'registry.json'), true, workflows);
  const app = new Workbench(workspace, { run: false, decide: false, cancel: false, resume: false });
  await app.dashboard();
  const scope = {
    ...baseView,
    groupBy: ['metadata.suite', 'metadata.case_id'],
    compareBy: 'metadata.wave',
  };
  const ability = await app.analyze(scope);
  expect(ability).toMatchObject({
    comparison: { paired: 2, measured: 2, meanGain: 0.4 },
    groups: [
      { variant: 'v0' },
      {
        variant: 'v1',
        retries: { runs: 1 },
        branches: { runs: 1, rounds: 1, processes: 4 },
        first: { runs: 2, agents: 0, processes: 14 },
      },
    ],
  });
  // Python can address a run by its stable ID. The browser sees only the corresponding handle.
  const expected = structuredClone(analysis.comparison);
  const registered = workspace.runs();
  expect(expected.samples).toHaveLength(2);
  for (const sample of expected.samples) {
    for (const side of [sample.baseline, sample.proposed]) {
      expect(registered).toContain(side.id);
      side.id = handle(side.id);
    }
  }
  expect(ability.comparison).toStrictEqual(expected);
  const id = handle(results[0].runId);
  const view = await app.read(id, true);
  const summaryRun = (await app.dashboard()).runs.find(run => run.id === id)!;
  const winner = view.history!.rounds!.findLast(round => round.selected)!.strategy!;
  expect(summaryRun).toMatchObject({
    strategy: Array.from(winner.text).slice(0, 120).join(''),
    strategySource: 'workflow',
  });
  expect(view.history).toMatchObject({
    partial: false,
    rounds: [
      {
        round: 1,
        strategy: { source: 'workflow', text: expect.stringContaining('加零') },
        metrics: { instructions: 7 },
      },
      { round: 2, metrics: { instructions: 5 } },
      { round: 3, metrics: { instructions: 3 }, selected: true },
    ],
  });
  const first = view.history!.rounds![0]!;
  expect((await app.artifact(id, first.candidate, 1024)).toString().trim()).toBe('x 3 4 + + 1 *');
  expect((await app.artifact(id, first.attachment!, 1024)).toString()).toContain('256/256');
  await expect(app.artifact(id, 'a'.repeat(64), 1024)).rejects.toThrow(/blob_not_found/);
  const invalid = await app.read(handle(rejected.runId), true);
  expect(invalid.outputs).toEqual([]);
  expect(invalid.history?.rounds?.map(item => item.verdict)).toEqual(['failed', 'failed']);
  const { owner } = workspace.binding(results[0].runId);
  const { branch, replay } = await checkBranches(
    workspace,
    dir,
    request,
    results[0].runId,
    explorations,
    view.outputs.find(output => output.kind === 'candidate')!.digest,
  );
  const receipts = new DatabaseSync(join(owner.dataDir, 'receipts.sqlite'));
  try {
    receipts.exec(`UPDATE process_receipts SET external_unknown=1 WHERE execution_seq=(
      SELECT MIN(execution_seq) FROM process_receipts WHERE runner_id='shell-evaluator')`);
    // Terminal verification replays every round, including the first non-winning candidate.
    const invalidReceipt = /Operation does not match its committed evidence/;
    await expect(app.read(id, true)).rejects.toThrow(invalidReceipt);
    await expect(branch({ idempotencyKey: 'lost' })).rejects.toThrow(invalidReceipt);
    expect((await branch({})).runId).toBe(replay.runId);
    await expect(app.artifact(id, first.candidate, 1024)).rejects.toThrow(invalidReceipt);
    await expect(app.artifact(id, view.outputs[0]!.digest, 1024)).rejects.toThrow(invalidReceipt);
    expect((await app.dashboard()).runs.find(run => run.id === id)).toMatchObject({
      phase: 'unavailable',
    });
    receipts.exec(
      "UPDATE process_receipts SET external_unknown=1 WHERE runner_id='shell-evaluator'",
    );
    await expect(executeWorkflowHost({ ...owner, action: 'status' })).rejects.toThrow(/evidence/);
    expect((await app.analyze(scope)).comparison).toMatchObject({
      paired: 1,
      excluded: { unverified: 1 },
    });
  } finally {
    receipts.close();
  }
}, 60000);

it('[os-agent] delivers through the actual stdin port on the next matching call and marks later advice undelivered', async () => {
  const { state, submit, dataDir, registry } = repairProfile(false, true);
  const { runId, status } = await submit('guided');
  const { owner } = state.binding(runId);
  const read = () => executeWorkflowHost({ ...owner, action: 'status' });
  expect(status.guidance).toMatchObject({ roles: ['fix', 'diagnose'], messages: [] });
  const decide = async () => {
    const current = await read();
    await state.write(writer =>
      writer.decide(runId, current.approval!.id!, 'approve', current.approval!.id!),
    );
    return read();
  };
  const modulePath = fileURLToPath(new URL('../../../clients/python', import.meta.url));
  const feedback = execFileSync(
    hostPython(),
    [
      '-c',
      `import sys
sys.path.insert(0,sys.argv[1])
from adf_client import Client
with Client.local(executable=sys.argv[2:4],workspace=sys.argv[4],registry=sys.argv[5]) as client:
    first=client.suggest(sys.argv[6], "smaller diff", idempotency_key="advice")
    assert first==client.suggest(sys.argv[6], "smaller diff", idempotency_key="advice")
    print(first["role"])`,
      modulePath,
      process.execPath,
      cli,
      dataDir,
      registry,
      runId,
    ],
    { encoding: 'utf8' },
  );
  expect(feedback.trim()).toBe('fix');
  expect((await read()).approval).toEqual(status.approval);
  const review = await decide();
  expect(review.approval?.artifact).toBeDefined();
  expect(review.guidance?.messages).toMatchObject([{ role: 'fix', state: 'pending' }]);
  const approval = await decide();
  expect(approval.approval?.value).toMatchObject({ step: 'fix', guidance: ['smaller diff'] });
  const app = new Workbench(state, { run: false, decide: false, cancel: false, resume: false });
  const id = (await app.dashboard()).runs[0]!.id;
  expect(JSON.stringify(await app.read(id, true))).not.toContain('smaller diff');
  const late = { role: 'fix', text: 'one more', key: 'late' };
  await suggestWorkflow(owner, late);
  expect((await read()).approval).toEqual(approval.approval);
  const completed = await decide();
  expect(completed).toMatchObject({
    status: 'verified',
    guidance: {
      closed: true,
      messages: [
        { role: 'fix', state: 'entered', call: 1 },
        { role: 'fix', state: 'undelivered' },
      ],
    },
  });
  expect((await app.read(id, true)).history).toMatchObject({
    partial: false,
    rounds: [
      {
        round: 1,
        verdict: 'passed',
        strategy: { source: 'agent', text: 'Changed only the output' },
      },
    ],
  });
  expect(
    (await app.analyze({ ...baseView, groupBy: ['metadata.area.library'] })).groups,
  ).toMatchObject([
    { completed: 1, autonomous: 0, guided: 1, delivered: 1, first: { agents: 2, processes: 4 } },
  ]);
  expect(await suggestWorkflow(owner, late)).toMatchObject({ role: 'fix' });
  await expect(suggestWorkflow(owner, { ...late, key: 'other' })).rejects.toThrow(/closed/);
}, 40000);

async function checkBranches(
  workspace: Workspace,
  dir: string,
  request: string,
  parent: string,
  explorations: { mode: string; runId: string }[],
  bestDigest: string,
) {
  const history = (runId: string) => {
    const db = new DatabaseSync(join(workspace.binding(runId).owner.dataDir, 'receipts.sqlite'), {
      readOnly: true,
    });
    try {
      return db
        .prepare('SELECT attempt_id FROM process_receipts')
        .all()
        .map(row => row.attempt_id);
    } finally {
      db.close();
    }
  };
  const attempts = history(parent);
  for (const child of explorations) {
    const ids = history(child.runId);
    expect(ids).toHaveLength(4);
    expect(ids.some(item => attempts.includes(item))).toBe(false);
    const { status } = await new WorkflowInspector().read(
      workspace.binding(child.runId).owner,
      true,
    );
    expect(status).toMatchObject({
      task: { origin: { mode: child.mode, runId: parent, round: 1 } },
      delivery: { usage: { rounds: 1 } },
    });
  }
  const requestFork = {
    mode: 'artifact',
    runId: parent,
    round: 1,
    idempotencyKey: 'u8.offset.round1.artifact',
    budget: { rounds: 1 },
  };
  writeFileSync(request, JSON.stringify(requestFork));
  const replay = JSON.parse(
    execFileSync(
      process.execPath,
      [
        cli,
        'fork',
        '--registry',
        join(dir, 'registry.json'),
        '--data-dir',
        workspace.root,
        '--request',
        request,
      ],
      { encoding: 'utf8' },
    ),
  );
  expect(replay.runId).toEqual(explorations[0]!.runId);
  const branch = (updates: Record<string, unknown>) =>
    workspace.write(writer => writer.fork(forkRequest({ ...requestFork, ...updates })));
  await expect(branch({ round: 2 })).rejects.toThrow(/idempotency_conflict/);
  await expect(branch({ idempotencyKey: 'over', budget: { rounds: 5 } })).rejects.toThrow(/budget/);
  await expect(branch({ idempotencyKey: 'after-end', round: 4 })).rejects.toThrow(/historical/);
  await expect(branch({ idempotencyKey: 'advice', guidance: { text: 'inline' } })).rejects.toThrow(
    /recipient/,
  );
  expect(workspace.runs()).toHaveLength(6);
  const inherited = await branch({ idempotencyKey: 'best', round: 3 });
  expect(inherited.status).toMatchObject({
    delivery: { usage: { rounds: 1 }, metrics: { instructions: 3 } },
  });
  expect(
    (await new WorkflowInspector().read(workspace.binding(inherited.runId).owner, true)).inspection
      .history?.rounds,
  ).toMatchObject([{ selected: true, baseline: bestDigest }]);

  return { branch, replay };
}

it('validates fork requests and never accepts raw checkpoint state or role grants', () => {
  const request = { idempotencyKey: 'a', round: 1, mode: 'artifact', runId: '1'.repeat(64) };
  expect(forkRequest(request)).toEqual(request);
  expect(() => forkRequest({ ...request, mode: 'state' })).toThrow();
  for (const change of [
    { checkpoint: {} },
    { mode: 'resume' },
    { round: 0 },
    { budget: { rounds: 1, tools: ['run'] } },
    { guidance: { text: ' ' } },
    { guidance: { text: 'ok', permissions: 'all' } },
  ]) {
    expect(() => forkRequest({ ...request, ...change })).toThrow(/Invalid exploration/);
  }
  expect(() => ownerTask('example', '/', { explore: ['state'] })).toThrow(/artifact/);
  expect(() => ownerTask('example', '/', { explore: ['artifact'] })).toThrow(/evidence/);
});

it('[os-candidate] cannot turn a failed candidate into its own reference on an artifact branch', async () => {
  const root = directory();
  const registry = join(root, 'registry.json');
  const policy = join(root, 'policy.json');
  const config = join(root, 'config.json');
  writeFileSync(
    registry,
    JSON.stringify({
      rejected: {
        config,
        policy,
        task: {
          evidence: true,
          explore: ['artifact'],
          inputs: { source: { kind: 'text', entry: true, roles: ['evaluate'] } },
        },
      },
    }),
  );
  const template = {
    template: 'compiler-opt',
    budget: { maxIterations: 1 },
    generator: {
      runner: 'shell-exec',
      command: {
        executable: hostPython(),
        args: ['-I', '-c', "from pathlib import Path; Path('candidate').write_text('x 24 +')"],
      },
    },
    evalSpec: {
      metric: 'instructions',
      direction: 'minimize',
      aggregation: 'exact',
      verifierExecutable: hostPython(),
      toolchainVersion: 'test',
      compilerArgs: [],
      verifier: { text: readFileSync(join(dirname(demo), 'verify.py'), 'utf8') },
      testSet: { text: '256' },
      referenceOutput: { text: 'task/source' },
    },
  };
  writeFileSync(config, JSON.stringify(sampleConfig(template)));
  writeFileSync(policy, JSON.stringify({ trustedExecution: [] }));
  const profile = ownerProfiles(registry).get('rejected')!;
  const { trustedExecution } = taskDefinition({
    workflows,
    ...profile,
    task: profile.task!,
  }).description;
  writeFileSync(policy, JSON.stringify({ trustedExecution }));
  const workspace = new Workspace(join(root, 'state'), registry, true, workflows);
  const parent = await workspace.write(writer =>
    writer.submit('rejected', 'bad', {
      task: { inputs: { source: 'x 42 +' }, metadata: { case: 'bad' } },
    }),
  );
  expect(parent.status.status).toBe('no_valid_candidate');
  const branch = await workspace.write(writer =>
    writer.fork({ runId: parent.runId, mode: 'artifact', round: 1, idempotencyKey: 'artifact' }),
  );
  expect(branch.status).toMatchObject({
    status: 'no_valid_candidate',
    delivery: { state: 'failed' },
    task: { origin: { verdict: 'failed' } },
  });
  writeFileSync(
    config,
    JSON.stringify(sampleConfig({ ...template, budget: { maxIterations: 2 } })),
  );
  const fork = (idempotencyKey: string) =>
    workspace.write(writer =>
      writer.fork({ runId: parent.runId, mode: 'artifact', round: 1, idempotencyKey }),
    );
  // A compatible revision can change the limit. The original evaluator input stays pinned.
  const changed = await fork('changed');
  expect(changed.status.task?.revision).not.toBe(parent.status.task?.revision);
  expect(changed.status).toMatchObject({
    status: 'no_valid_candidate',
    delivery: { state: 'failed' },
    task: { origin: { verdict: 'failed' }, explore: { maxRounds: 2 } },
  });
  const profiles = JSON.parse(readFileSync(registry, 'utf8'));
  profiles.rejected.task.inputs.source.roles = [];
  writeFileSync(registry, JSON.stringify(profiles));
  await expect(fork('different-ports')).rejects.toThrow(
    /Incompatible exploration or input contract/,
  );
  delete profiles.rejected.task.explore;
  writeFileSync(registry, JSON.stringify(profiles));
  await expect(fork('withdrawn')).rejects.toThrow(/does not admit exploration/);
  expect(workspace.runs()).toHaveLength(3);
}, 30000);
