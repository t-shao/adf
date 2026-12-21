import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { loadHostPolicy, MemoryHost } from '@adf/runtime/host';
import { expect, it } from 'vitest';
import { syntheticHoldout, syntheticPair } from '../../runtime/tests/fixtures/rsi.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { bugTriageExecutionNodes } from '../src/templates/bug-triage.js';
import { compilerOptExecution } from '../src/templates/compiler-opt.js';
import { generatorNode } from '../src/templates/workflow.js';
import { inspectorSnapshot } from '../src/web/inspector.js';
import { readCatalog } from '../src/web/ui/approval.js';
import { Workbench } from '../src/web/workbench.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';

const topics = ['parser'];
const copy = (input: string, output: string) => ({
  executable: '/bin/cp',
  args: [`{{input.${input}}}`, `{{output.${output}}}`],
});

function fixture(
  root: string,
  verify = { executable: '/bin/test', args: ['-s', '{{input.candidate}}'] },
) {
  const executable = join(root, 'codex');
  const credentials = join(root, 'login');
  mkdirSync(credentials, { mode: 0o700 });
  writeFileSync(join(credentials, 'auth.json'), 'synthetic-noncredential', { mode: 0o600 });
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
test ! -e adfMemory || exit 10
case "$*" in
  *"details-only"*|*"memory.sqlite"*) exit 11 ;;
esac
if test -f diagnosis; then
  case "$*" in
    *"mcp_servers.memory="*"prior repair"*) printf 'fixed' > candidate ;;
    *) exit 12 ;;
  esac
else
  printf 'diagnosis' > diagnosis
fi
`;
  writeFileSync(executable, script, { mode: 0o700 });
  const generator = { runner: 'codex', executable, memory: { topics }, memories: ['static'] };
  const workflow = {
    template: 'bug-triage',
    input: { text: 'broken' },
    budget: { maxIterations: 1 },
    reproduce: copy('source', 'reproduction'),
    diagnose: { ...generator, prompt: 'Diagnose the problem.' },
    fix: { ...generator, prompt: 'Fix the problem.' },
    verify,
  };
  const config = join(root, 'workflow.yaml');
  const policyPath = join(root, 'policy.json');
  const nodes = bugTriageExecutionNodes(workflow, new TemplateAssets({}));
  const memory = { project: 'parser', directory: join(root, 'project'), topics };
  const policy = {
    trustedExecution: Object.values(nodes).map(node => ({
      runner: node.runner,
      nodeDigest: digest(node),
    })),
    debugCredentials: { codex: { CODEX_HOME: credentials } },
    memory,
  };
  writeFileSync(config, JSON.stringify(workflow));
  writeFileSync(policyPath, JSON.stringify(policy));
  const options = { policyPath, runners: { codex: { executable } }, dataDir: join(root, 'run') };
  return { config, options, policy, workflow };
}

it('limits corrections to a registered role and shows the frozen context separately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-context-'));
  const { config, policy, options } = fixture(root);
  const project = MemoryHost.open(policy.memory);
  try {
    const registry = join(root, 'registry.json');
    writeFileSync(
      registry,
      JSON.stringify({ repair: { config, policy: options.policyPath, runners: options.runners } }),
    );
    const workspace = new Workspace(join(root, 'state'), registry, true);
    const app = new Workbench(workspace, {
      run: false,
      resume: false,
      decide: false,
      cancel: false,
      memory: true,
      feedback: true,
    });
    const id = await project.observe({
      role: 'diagnose',
      workflow: 'bug-triage',
      topics,
      partition: 'development',
      reportDigest: digest('result'),
      runId: 'prior',
      summary: 'Old finding',
      fact: 'Development record',
    });
    const start = await workspace.write(writer => writer.submit('repair', 'first'));
    const data = await app.dashboard();
    const run = data.runs[0]!.id;
    expect(start.status.memory?.runId).toBeTruthy();
    expect(JSON.stringify(data)).not.toContain('Old finding');
    const view = await app.learning({ run });
    if (!('scope' in view)) throw new Error('Missing learning page');
    expect(view.history?.entries).toMatchObject([{ text: 'Development record', reads: 0 }]);
    expect(view.records).toEqual([]);
    expect(JSON.stringify(view)).not.toContain(root);
    expect(JSON.stringify(view)).not.toContain('prior');
    const scope = view.scope.id;
    const correction = { scope, id, action: 'correct', text: 'Check the token boundary.' };
    await expect(
      app.feedback({ ...correction, scope: view.options.find(item => item.role === 'fix')!.id }),
    ).rejects.toThrow();
    await expect(app.feedback({ ...correction, strategies: ['unauthorized'] })).rejects.toThrow();
    await app.feedback(correction);
    await app.feedback(correction);
    expect(await app.learning({ run })).toEqual(view);
    const current = await app.learning({ scope });
    if (!('scope' in current)) throw new Error('Missing corrected record');
    expect(current.records).toMatchObject([
      { fact: correction.text, kind: 'correction', previous: 'Old finding' },
    ]);
    const updated = await workspace.write(writer => writer.submit('repair', 'next'));
    expect(JSON.stringify(updated.status.approval)).toContain('Check the token boundary.');
    const retract = {
      scope,
      id: current.records[0]!.id,
      action: 'retract',
      text: 'Wrong assumption.',
    };
    await app.feedback(retract);
    expect(await app.learning({ scope })).toMatchObject({ records: [] });
    writeFileSync(registry, '{}');
    await expect(app.feedback(retract)).rejects.toThrow();
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('[os-agent] requires a separate node grant and keeps the approved Skill across rollback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-rsi-cli-'));
  try {
    const { config, workflow, policy, options } = fixture(root);
    const executable = workflow.diagnose.executable;
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
case "$*" in
  *"Check the failing token first."*"Include the token offset."*) printf 'diagnosis' > diagnosis ;;
  *) exit 22 ;;
esac
`,
    );
    const { diagnose } = bugTriageExecutionNodes(workflow, new TemplateAssets({}));
    const scope = { workflow: workflow.template, role: 'diagnose', topics };
    const target = { workflow: scope.workflow, role: scope.role, node: diagnose };
    const skill =
      '---\nname: parse-input\ndescription: Token checks\n---\nCheck the failing token first.';
    const decision = { owner: 'synthetic-owner', reason: 'Check pinned revision' };
    const project = MemoryHost.open(policy.memory);
    try {
      await project.observe({
        ...scope,
        partition: 'development',
        runId: 'prior',
        taskDigest: digest('token'),
        fact: 'details-only',
        summary: 'parser feedback',
        reportDigest: digest('prior-report'),
      });
      const { rsi } = project;
      const draft = rsi.propose({
        target,
        topics,
        basis: 'observations',
        summary: 'Check the failing token',
        change: {
          kind: 'skill',
          id: 'parse-input',
          text: skill,
          references: { 'references/tokens.md': 'Include the token offset.' },
        },
        holdouts: [syntheticHoldout()],
      });
      const put = (release: string | { version: string }) =>
        writeFileSync(
          config,
          JSON.stringify({ ...workflow, diagnose: { ...workflow.diagnose, release } }),
        );
      const start = (name: string) =>
        executeWorkflowHost({ ...options, dataDir: join(root, name), config, action: 'run' });
      put(draft.id);
      await expect(start('draft')).rejects.toThrow(/inactive/);
      const review = rsi.review(draft.id, [syntheticPair(draft.tests[0]!)]);
      const release = rsi.publish(review.id, decision);
      put(release.id);
      await expect(start('no-grant')).rejects.toThrow(/absent from the host policy/);
      const revised = rsi.resolve(target, release.id);
      policy.trustedExecution.push({ runner: diagnose.runner, nodeDigest: digest(revised.node) });
      writeFileSync(options.policyPath, JSON.stringify(policy));
      const waiting = await start('run');
      expect(waiting.status).toBe('waiting_approval');
      expect(waiting.approval?.value).toMatchObject({
        prompt: workflow.diagnose.prompt,
        skills: [`${skill}\n\n## references/tokens.md\n\nInclude the token offset.`],
      });
      expect(waiting.releases).toEqual({ diagnose: release.id });
      const visible = inspectorSnapshot(waiting);
      expect(visible.releases).toEqual(waiting.releases);
      expect(JSON.stringify(visible)).not.toContain('failing token');
      const grants = { run: false, decide: false, cancel: false, resume: false };
      const snapshot = await new Workbench(options, grants).read('current', true);
      expect(snapshot).toMatchObject({
        phase: 'waiting_approval',
        releases: { diagnose: release.id },
        memory: {
          roles: expect.arrayContaining([
            expect.objectContaining({ role: 'diagnose', entries: 1 }),
          ]),
        },
      });
      expect(snapshot).not.toHaveProperty('review');
      for (const secret of [
        root,
        'failing token',
        'parser feedback',
        'details-only',
        'synthetic-noncredential',
      ])
        expect(JSON.stringify(snapshot)).not.toContain(secret);
      const inspector = new Workbench(options, { ...grants, decide: true });
      const actionable = await inspector.read('current', true);
      expect(actionable.review).toMatchObject({
        agent: {
          skills: [expect.stringContaining('Include the token offset.')],
          memories: expect.arrayContaining([expect.stringContaining('details-only')]),
        },
      });
      const approval = actionable.review;
      if (!approval || !('agent' in approval)) throw new Error('Expected an agent approval');
      const { agent } = approval;
      const catalog = readCatalog(agent);
      expect(catalog?.entries).toEqual([
        expect.objectContaining({ text: expect.stringContaining('details-only') }),
      ]);
      expect(catalog?.raw).toBe(agent.memories.at(-1));
      expect(readCatalog({ ...agent, inputs: [] })).toBeUndefined();
      expect(
        readCatalog({ ...agent, memories: [...agent.memories, 'other format'] }),
      ).toBeUndefined();
      const program = readFileSync(executable, 'utf8');
      writeFileSync(executable, program.replace('exit 22', 'exit 23'));
      expect((await inspector.dashboard()).runs[0]?.phase).toBe('unavailable');
      await expect(inspector.read('current', true)).rejects.toThrow(/policy changed/);
      await expect(
        inspector.act('current', 'decide', {
          key: 'changed',
          approval: waiting.approval!.id!,
          decision: 'approve',
        }),
      ).rejects.toThrow(/policy changed/);
      writeFileSync(executable, program);
      expect((await inspector.read('current', true)).review).toEqual(actionable.review);
      const rollback = rsi.rollback(release.id, decision);
      await expect(start('stale')).rejects.toThrow(/inactive/);
      put({ version: release.id });
      const pinned = await start('pinned');
      expect(pinned.releases).toEqual(waiting.releases);
      put('stable');
      expect((await start('stable')).releases).toEqual({ diagnose: rollback.id });
      rsi.revoke(release.id, decision);
      put({ version: release.id });
      await expect(start('revoked')).rejects.toThrow(/Revoked/);
      expect(await executeWorkflowHost({ ...options, action: 'status' })).toEqual(waiting);
      const next = await executeWorkflowHost({
        ...options,
        action: 'decide',
        decision: 'approve',
        approval: waiting.approval!.id!,
      });
      expect(next.approval?.diagnosis).toBeDefined();
      expect(next.releases).toEqual(waiting.releases);
    } finally {
      project.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it('[os-agent] follows a stable release on new tasks and checks the frozen authority on resume after revocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-stable-'));
  const { config, workflow, policy, options } = fixture(root);
  const project = MemoryHost.open(policy.memory);
  try {
    const { diagnose } = bugTriageExecutionNodes(workflow, new TemplateAssets({}));
    const target = { workflow: workflow.template, role: 'diagnose', node: diagnose };
    await project.observe({
      partition: 'development',
      workflow: target.workflow,
      role: target.role,
      topics,
      runId: 'prior',
      taskDigest: digest('prior'),
      reportDigest: digest('report'),
      fact: 'prior issue',
      summary: 'observed',
    });
    const { rsi } = project;
    const draft = rsi.propose({
      target,
      topics,
      basis: 'observations',
      summary: 'locate the file',
      change: { kind: 'prompt', text: 'Locate the file.' },
      holdouts: [syntheticHoldout()],
    });
    const review = rsi.review(draft.id, [syntheticPair(draft.tests[0]!)]);
    const decision = { owner: 'fixture', reason: 'explicit release' };
    const release = rsi.publish(review.id, decision);
    policy.trustedExecution.push({
      runner: diagnose.runner,
      nodeDigest: digest(rsi.select(target, 'stable').node),
    });
    writeFileSync(options.policyPath, JSON.stringify(policy));
    writeFileSync(
      config,
      JSON.stringify({ ...workflow, diagnose: { ...workflow.diagnose, release: 'stable' } }),
    );
    const registry = join(root, 'registry.json');
    writeFileSync(
      registry,
      JSON.stringify({
        repair: { config, policy: options.policyPath, runners: options.runners, task: {} },
      }),
    );
    const workspace = new Workspace(join(root, 'state'), registry, true);
    const submit = (key: string) => workspace.write(writer => writer.submit('repair', key));
    const original = await submit('a');
    expect(original.status.approval?.value).toMatchObject({ prompt: 'Locate the file.' });
    rsi.revoke(release.id, decision, release.id);
    await expect(submit('blocked')).rejects.toThrow(/Revoked/);
    expect(await submit('a')).toEqual(original);
    const approval = original.status.approval!.id!;
    const resumed = await workspace.write(writer =>
      writer.decide(original.runId, approval, 'approve', 'decide'),
    );
    expect(resumed).toMatchObject({
      status: 'waiting_approval',
      releases: { diagnose: release.id },
    });
    const rollback = rsi.rollback(release.id, decision);
    const next = await submit('b');
    expect(next.status.releases).toEqual({ diagnose: rollback.id });
    expect(next.status.approval?.value).toMatchObject({ prompt: workflow.diagnose.prompt });
    expect(next.status.task!.revision).not.toBe(original.status.task!.revision);
    expect(workspace.runs()).toHaveLength(2);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it('reserves owner-controlled memory options and requires a new grant for the declared port', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-memory-policy-'));
  try {
    const generator = { runner: 'codex', prompt: 'Prompt', memories: ['static'] };
    const make = (config: unknown) =>
      generatorNode(config, 'fix', 'input', 'output', new TemplateAssets({}));
    const plain = make(generator);
    const enabled = make({ ...generator, memory: { topics } });
    expect(digest(plain)).not.toBe(digest(enabled));
    expect(enabled.config.memories).toEqual(plain.config.memories);
    expect(enabled.inputs.adfMemory).toEqual({ kind: 'json', required: true });
    expect(enabled.config.inputFiles).toEqual({ input: 'input' });
    for (const memory of [
      { topics, service: 'untrusted' },
      { topics, limit: 10 },
      { topics: [] },
      { topics: ['x', 'x'] },
    ]) {
      expect(() => make({ ...generator, memory })).toThrow();
    }
    expect(() =>
      make({ runner: 'shell-exec', memory: { topics }, command: copy('input', 'output') }),
    ).toThrow();
    const { options, policy, config } = fixture(root);
    for (const memory of [
      { ...policy.memory, directory: 'relative' },
      { ...policy.memory, limits: { entries: 0 } },
      { ...policy.memory, limits: { recallBytes: Infinity } },
      { ...policy.memory, strategyMetrics: ['unroll', 'unroll'] },
      { ...policy.memory, strategyMetrics: ['strategy.*'] },
      { ...policy.memory, unknown: true },
      { ...policy.memory, hindsight: { baseUrl: 'https://hindsight.invalid' } },
    ]) {
      writeFileSync(options.policyPath, JSON.stringify({ ...policy, memory }));
      expect(() => loadHostPolicy(options.policyPath)).toThrow(/memory/);
    }
    writeFileSync(options.policyPath, JSON.stringify({ ...policy, memory: undefined }));
    await expect(executeWorkflowHost({ ...options, action: 'run', config })).rejects.toThrow(
      /memory/i,
    );
    const rule = { runner: enabled.runner, nodeDigest: digest(enabled) };
    const allows = (allowedTopics: string[]) => {
      writeFileSync(
        options.policyPath,
        JSON.stringify({
          ...policy,
          trustedExecution: [rule],
          memory: { ...policy.memory, topics: allowedTopics },
        }),
      );
      return loadHostPolicy(options.policyPath).allowsExecutionNode!;
    };
    expect(allows(['different'])(enabled, undefined)).toBe(false);
    expect(allows(topics)(enabled, undefined)).toBe(true);
    expect(allows(topics)(plain, undefined)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('[os-agent] pins all bug-triage roles across approvals, records verification and reuses it only next run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-memory-cli-'));
  try {
    const { options, policy, config } = fixture(root);
    const { memory } = policy;
    const scope = { workflow: 'bug-triage', role: 'fix', topics };
    const fact = {
      ...scope,
      partition: 'development' as const,
      runId: 'previous',
      reportDigest: digest('prior'),
      summary: 'prior repair',
      fact: 'details-only',
    };
    const seed = MemoryHost.open(memory);
    await seed.observe(fact);
    seed.close();
    const before = await executeWorkflowHost({ ...options, action: 'run', config });
    expect(before.status).toBe('waiting_approval');
    expect(before.memory?.roles.diagnose?.entries).toBe(0);
    expect(before.memory?.roles.fix?.entries).toBe(1);
    const unavailable = join(root, 'offline');
    renameSync(memory.directory, unavailable);
    expect(await executeWorkflowHost({ ...options, action: 'status' })).toEqual(before);
    expect(await executeWorkflowHost({ ...options, action: 'resume' })).toEqual(before);
    renameSync(unavailable, memory.directory);
    const updates = MemoryHost.open(memory);
    await updates.observe({
      ...fact,
      runId: 'concurrent',
      fact: 'new feedback',
      summary: 'concurrent',
    });
    updates.close();
    const approve = (id: string) =>
      executeWorkflowHost({ ...options, action: 'decide', approval: id, decision: 'approve' });
    const review = await approve(before.approval!.id!);
    const fix = await approve(review.approval!.id!);
    const value = fix.approval!.value as { inputs: string[]; memories: string[] };
    expect(value.inputs).toContain('adfMemory');
    expect(value.memories[0]).toBe('static');
    const granted = JSON.parse(value.memories[1]!);
    expect(granted.catalog).toContain('prior repair');
    expect(granted.catalog).not.toMatch(/details-only|concurrent/);
    expect(granted.entries[0].text).toBe('details-only');
    expect(granted.digest).toEqual(before.memory?.roles.fix?.digest);
    // Lose the project only after approval. The verifier receipt precedes feedback and graph commit.
    renameSync(memory.directory, unavailable);
    const replacement = MemoryHost.open(memory);
    replacement.close();
    await expect(approve(fix.approval!.id!)).rejects.toThrow(/Missing frozen memory run/);
    const stopped = await executeWorkflowHost({ ...options, action: 'status' });
    expect(stopped.status).toBe('pending');
    expect(stopped.executions.entries).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    const untouched = MemoryHost.open(memory);
    expect(untouched.exportDevelopment(scope).documents).toHaveLength(0);
    expect(untouched.exportDevelopment({ ...scope, role: 'diagnose' }).documents).toHaveLength(0);
    untouched.close();
    renameSync(memory.directory, join(root, 'replacement'));
    renameSync(unavailable, memory.directory);
    const result = await executeWorkflowHost({ ...options, action: 'resume' });
    expect(result.status).toBe('verified');
    expect(result.executions).toEqual(stopped.executions);
    expect(result.memory).toEqual(before.memory);
    expect(result.memoryActivity).toMatchObject({
      partial: false,
      roles: {
        fix: { feedback: 1, sessions: 1, reads: 0 },
        diagnose: { feedback: 1, sessions: 0 },
      },
    });
    const publicStatus = inspectorSnapshot(result);
    expect(publicStatus.memory?.roles).toContainEqual(
      expect.objectContaining({
        role: 'fix',
        retrieval: 'local',
        entries: 1,
        feedback: 1,
        reads: 0,
      }),
    );
    const serialized = JSON.stringify(publicStatus.memory);
    expect(serialized).not.toContain(granted.digest);
    expect(serialized).not.toContain(result.memory!.runId);
    expect(serialized).not.toMatch(/prior repair|details-only|concurrent/);
    expect(await executeWorkflowHost({ ...options, action: 'resume' })).toEqual(result);
    const next = await executeWorkflowHost({
      ...options,
      dataDir: join(root, 'next'),
      action: 'run',
      config,
    });
    expect(next.memory?.runId).not.toBe(result.memory?.runId);
    expect(next.memory?.roles.diagnose?.entries).toBe(1);
    expect(next.memory?.roles.fix?.entries).toBe(3);
    const audit = MemoryHost.open(memory);
    const facts = audit.exportDevelopment(scope);
    expect(facts.documents[0]?.document.runId).toBe(result.memory?.runId);
    expect(facts.documents[0]?.document.fact).toContain('Verification applies only to the repair');
    audit.close();
    const marker = join(options.dataDir, 'workflow-manifest.json');
    const manifest = JSON.parse(readFileSync(marker, 'utf8'));
    manifest.memory.snapshots.fix = next.memory?.roles.fix?.digest;
    writeFileSync(marker, JSON.stringify(manifest));
    await expect(executeWorkflowHost({ ...options, action: 'resume' })).rejects.toThrow(
      /manifest changed/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it.each([
  [1, 'budget_exhausted', 1],
  [2, 'aborted', 0],
] as const)(
  '[os-agent] distinguishes rejection from verifier failure on exit %i',
  async (code, status, feedback) => {
    const root = mkdtempSync(join(tmpdir(), 'adf-verification-'));
    try {
      const { options, policy, config } = fixture(root, {
        executable: hostPython(),
        args: ['-c', `raise SystemExit(${code})`, '{{input.candidate}}'],
      });
      const scope = { workflow: 'bug-triage', role: 'fix', topics };
      const project = MemoryHost.open(policy.memory);
      try {
        await project.observe({
          ...scope,
          partition: 'development',
          runId: 'previous',
          reportDigest: digest('prior'),
          summary: 'prior repair',
          fact: 'details-only',
        });
        let result = await executeWorkflowHost({ ...options, action: 'run', config });
        for (let index = 0; index < 3; index++) {
          result = await executeWorkflowHost({
            ...options,
            action: 'decide',
            decision: 'approve',
            approval: result.approval!.id!,
          });
        }
        expect(result.status).toBe(status);
        expect(await executeWorkflowHost({ ...options, action: 'resume' })).toEqual(result);
        expect(project.exportDevelopment(scope).documents).toHaveLength(1 + feedback);
        expect(project.exportDevelopment({ ...scope, role: 'diagnose' }).documents).toHaveLength(
          feedback,
        );
      } finally {
        project.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  45000,
);

it('[os-agent] [os-candidate] freezes compiler inputs across iterations and shares each verified result with new runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-memory-compiler-'));
  try {
    const executable = join(root, 'codex-fixture');
    const config = join(root, 'workflow.yaml');
    const policyPath = join(root, 'owner.json');
    const memory = {
      project: 'parser',
      directory: join(root, 'project'),
      topics,
      strategyMetrics: ['trim-newline'],
    };
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
if cat "${memory.directory}/memory.sqlite" >/dev/null 2>&1; then exit 1; fi
case "$*" in
  *"mcp_servers.memory="*|*"Development memory"*) exit 2 ;;
esac
if test -f incumbent; then
  printf 'parsed' > candidate
else
  printf 'parsed\\n' > candidate
fi
`,
      { mode: 0o700 },
    );
    const verifier = `import json, pathlib, sys
candidate, tests, expected, result = map(pathlib.Path, sys.argv[1:])
data = candidate.read_bytes()
result.write_text(json.dumps({
    "hardGatePassed": data.strip() == expected.read_bytes(),
    "metrics": {"size": len(data), "adf.strategy.trim-newline": int(data == data.strip()),
                "adf.strategy.unapproved": 1},
    "summary": "verifier text must stay private",
}))
`;
    const workflow = {
      template: 'compiler-opt',
      input: { text: 'parsed  ' },
      budget: { maxIterations: 2 },
      generator: { runner: 'codex', executable, prompt: 'Minimize size.', memory: { topics } },
      evalSpec: {
        metric: 'size',
        direction: 'minimize',
        aggregation: 'exact',
        verifierExecutable: hostPython(),
        toolchainVersion: 'byte-count-fixture',
        compilerArgs: [],
        verifier: { text: verifier },
        testSet: { text: 'fixture' },
        referenceOutput: { text: 'parsed' },
      },
    };
    const steps = compilerOptExecution(workflow, new TemplateAssets({}));
    const nodes = [steps.prepareBaseline, steps.generate, steps.evaluate, steps.consumeWinner];
    writeFileSync(config, JSON.stringify(workflow));
    writeFileSync(
      policyPath,
      JSON.stringify({
        memory,
        trustedExecution: nodes.map(node => ({ runner: node.runner, nodeDigest: digest(node) })),
        trustedEvaluators: [steps.evalSpec.manifest.verifierDigest],
        debugCredentials: { codex: { OPENAI_API_KEY: 'synthetic-noncredential' } },
      }),
    );
    const options = {
      policyPath,
      runners: { codex: { executable } },
      dataDir: join(root, 'first'),
    };
    const start = (name: string) =>
      executeWorkflowHost({ ...options, dataDir: join(root, name), action: 'run', config });
    const approve = (approval: string) =>
      executeWorkflowHost({ ...options, action: 'decide', approval, decision: 'approve' });
    const initial = await start('first');
    expect(initial.memory?.roles.generate?.entries).toBe(0);
    const midway = await approve(initial.approval!.id!);
    expect(midway.status).toBe('waiting_approval');
    expect(midway.memory).toEqual(initial.memory);
    const concurrent = await start('concurrent');
    expect(concurrent.memory?.roles.generate?.entries).toBe(1);
    expect(JSON.stringify(concurrent.approval?.value)).toContain('size=7');
    expect(JSON.stringify(concurrent.approval?.value)).not.toContain('verifier text');
    const done = await approve(midway.approval!.id!);
    expect(done.status).toBe('budget_exhausted');
    expect(done.memory).toEqual(initial.memory);
    expect(done.memoryActivity?.roles.generate?.feedback).toBe(2);
    expect(done).toMatchObject({
      winner: { score: 6, candidate: { memoryDigest: initial.memory?.roles.generate?.digest } },
    });
    expect(await executeWorkflowHost({ ...options, action: 'resume' })).toEqual(done);
    const next = await start('next');
    expect(next.memory?.roles.generate?.entries).toBe(2);
    expect(JSON.stringify(next.approval?.value)).toContain('trim-newline');
    expect(JSON.stringify(next.approval?.value)).not.toContain('unapproved');
    const project = MemoryHost.open(memory);
    try {
      const facts = project.exportDevelopment({
        workflow: 'compiler-opt',
        role: 'generate',
        topics,
      });
      expect(facts.documents[0]?.document.implementation).toMatchObject({
        strategies: ['trim-newline'],
        measurement: { hardPassed: true, metric: 'size', direction: 'minimize', value: 6 },
        evalSpecDigest: steps.evalSpec.digest,
      });
      expect(facts.documents[1]?.document.implementation).toBeUndefined();
      expect(project.inspect(facts.documents[1]!.id).evalSpecDigest).toBe(steps.evalSpec.digest);
    } finally {
      project.close();
    }
    const replay = await executeWorkflowHost({
      ...options,
      dataDir: join(root, 'concurrent'),
      action: 'resume',
    });
    expect(replay).toEqual(concurrent);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
