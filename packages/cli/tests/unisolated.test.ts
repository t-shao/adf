import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import {
  hostPython,
  inspectIsolationCapabilities,
  loadHostPolicy,
  unisolatedHostFingerprint,
  unisolatedRiskTextVersion,
} from '@adf/runtime';
import {
  BlobStore,
  createHostCompiler,
  createLocalWorker,
  pinDeployment,
  prepareLocalCodex,
  ReceiptStore,
  RunArchive,
  workflowWorker,
} from '@adf/runtime/host';
import { Annotation, END, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished } from 'vitest';
import { bugTriageWorkflow } from '../../../examples/bug-triage/workflow.mjs';
import { prepareCompilerHoldout } from '../../../examples/compiler-opt/validation.mjs';
import { compilerOptExecution } from '../../../examples/compiler-opt/workflow.mjs';
import { authorize } from '../src/authorize.js';
import { copyNode, type RegisteredWorkflow } from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { executeWorkflowHost, withCliArchive } from '../src/workflow-host.js';
import { WorkflowRegistry } from '../src/workflows/registry.js';
import { Workspace } from '../src/workspace.js';
import { sampleConfig, samples, workflows } from './sample-workflows.js';

const example = fileURLToPath(new URL('../../../examples/registered-workflow/', import.meta.url));
const bugTriageHost = fileURLToPath(
  new URL('../../../examples/bug-triage/host.mjs', import.meta.url),
);
const standalone = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const stamp = {
  deployment: 'unisolated',
  isolation: 'none',
  isolationLimits: ['no-os-isolation', 'no-filesystem-boundary'],
};

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-development-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'run');
  const policyPath = join(root, 'policy.json');
  const consentPath = join(root, 'consent.json');
  const consent = {
    operator: 'synthetic-test-owner',
    scope: ['agent', 'candidate'],
    riskTextVersion: unisolatedRiskTextVersion(),
    hostFingerprint: unisolatedHostFingerprint(),
    acceptedAt: new Date(Date.now() - 60000).toISOString(),
    expiresAt: new Date(Date.now() + 300000).toISOString(),
  };
  const write = (file: string, data: unknown) =>
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const policy = JSON.parse(readFileSync(join(example, 'policy.json'), 'utf8'));
  write(policyPath, { ...policy, deployment: 'unisolated' });
  write(consentPath, consent);
  const command = (cli: string, dir: string, action: string, ...args: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [cli, action, '--data-dir', dir, '--policy', policyPath, ...args],
        { encoding: 'utf8', stdio: 'pipe', timeout: 15000 },
      ),
    );
  return { root, dataDir, policyPath, consentPath, consent, write, command, policy };
}

it('requires private owner files, current risk, host, bounded consent and explicit capabilities', () => {
  const { root, policyPath, consentPath, consent, write, policy } = fixture();
  const grant = () => loadHostPolicy(policyPath);
  grant();
  for (const wrong of [
    { operator: '' },
    { scope: [] },
    { scope: ['shell'] },
    { scope: ['agent', 'agent'] },
    // The prior deployment notice did not address authorization of private materials.
    { riskTextVersion: 'c8e128b371d5af149012b9d38dbdc7b7c1272f225be717ec07e6e470e25bb283' },
    { hostFingerprint: 'elsewhere' },
    { expiresAt: undefined },
    { expiresAt: new Date(Date.now() - 1000).toISOString() },
    { acceptedAt: consent.expiresAt },
    { acceptedAt: new Date(Date.now() + 30000).toISOString() },
    { autoApprove: true },
    { dataApproved: true },
  ]) {
    write(consentPath, { ...consent, ...wrong });
    expect(grant).toThrow(/consent/i);
  }
  write(consentPath, consent);
  for (const file of [policyPath, consentPath, root]) {
    chmodSync(file, file === root ? 0o755 : 0o644);
    expect(grant).toThrow(/private|consent/i);
    chmodSync(file, file === root ? 0o700 : 0o600);
  }
  rmSync(consentPath);
  expect(grant).toThrow(/consent/i);
  const target = join(root, 'other.json');
  write(target, consent);
  symlinkSync(target, consentPath);
  expect(grant).toThrow(/consent/i);
  rmSync(consentPath);
  write(consentPath, consent);
  for (const extra of [{ allowDevelopmentTrajectories: true }, { memory: {} }]) {
    write(policyPath, { ...policy, deployment: 'unisolated', ...extra });
    expect(grant).toThrow();
  }
});

async function localFixture() {
  const owner = fixture();
  const { root, policyPath, consentPath, write, consent } = owner;
  const home = join(root, 'codex');
  mkdirSync(home, { mode: 0o700 });
  const login = join(home, 'auth.json');
  write(login, { synthetic: 'test-login' });
  const agent = (sandbox: string, id = 'codex') => ({
    kind: 'exec' as const,
    runner: { id, version: 1 },
    inputs: {},
    outputs: {},
    outcomes: ['done'],
    config: { sandbox, outputSpecs: { result: { fromLastMessage: true } } },
  });
  const read = agent('read-only');
  const edit = agent('workspace-write');
  const other = agent('read-only', 'agy');
  const file = {
    ...read,
    config: { sandbox: 'read-only', outputSpecs: { result: { relativePath: 'draft' } } },
  };
  const codex = { CODEX_HOME: home, HTTPS_PROXY: 'http://proxy.invalid:9000' };
  const policy = {
    deployment: 'unisolated',
    trustedExecution: [read, edit, other, file].map(node => ({
      runner: node.runner,
      nodeDigest: digest(node),
    })),
    debugCredentials: { codex },
  };
  write(policyPath, policy);
  const grant = {
    ...consent,
    scope: ['agent'],
    operator: userInfo().username,
    localCodex: (await prepareLocalCodex(policyPath)).binding,
    acceptedAt: new Date().toISOString(),
    riskTextVersion: unisolatedRiskTextVersion('current-user'),
  };
  write(consentPath, grant);
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, [standalone, 'authorize', '--policy', policyPath, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 15000,
    });
  return { ...owner, policy, grant, codex, read, edit, other, file, cli, login };
}

it('reuses one local login consent without extending it, then blocks execution on revocation', async () => {
  const { root, policyPath, consentPath, grant, read, edit, other, file, cli, login, write } =
    await localFixture();
  const before = readFileSync(consentPath);
  const first = loadHostPolicy(policyPath);
  expect(first.allowsExecutionNode?.(read, undefined)).toBe(true);
  for (const node of [edit, other, file])
    expect(first.allowsExecutionNode?.(node, undefined)).toBe(false);
  expect(cli()).toContain(grant.expiresAt);
  const records = ['first', 'second'].map(name => {
    const directory = join(root, name);
    mkdirSync(directory, { mode: 0o700 });
    const policy = loadHostPolicy(policyPath);
    expect(policy.unisolated).toEqual(grant);
    return pinDeployment(policy, directory, true);
  });
  expect(records[0]).not.toEqual(records[1]);
  // Equal-length in-place changes must not survive the original review.
  write(login, { synthetic: 'next-login' });
  expect(() => loadHostPolicy(policyPath)).toThrow(/login changed/);
  expect(() => cli()).toThrow(/login changed/);
  expect(cli('--revoke')).toContain('Revoked');
  expect(cli('--revoke')).toContain('Revoked');
  expect(() => loadHostPolicy(policyPath)).toThrow(/revoked/);
  expect(() => cli()).toThrow(/revoked/);
  rmSync(login);
  expect(loadHostPolicy(policyPath, 'status').unisolated).toEqual(grant);
  expect(loadHostPolicy(policyPath, 'cancel').unisolated).toEqual(grant);
  expect(readFileSync(consentPath)).toEqual(before);
}, 30000);

it('keeps current-user consent separate from dedicated policies and binds the exact scope and directory', async () => {
  const { root, policyPath, consentPath, grant, consent, codex, policy, write, cli } =
    await localFixture();
  const load = () => loadHostPolicy(policyPath);
  for (const changed of [
    { scope: ['agent', 'candidate'] },
    { riskTextVersion: consent.riskTextVersion },
    { localCodex: undefined },
    { operator: 'some-other-owner' },
    { localCodex: { ...grant.localCodex, extra: true } },
    { expiresAt: new Date(Date.parse(grant.acceptedAt) + 720 * 3600000 + 1).toISOString() },
  ]) {
    write(consentPath, { ...grant, ...changed });
    expect(load).toThrow(/consent/i);
  }
  write(consentPath, consent);
  expect(load).toThrow(/credentials/);
  write(policyPath, { ...policy, deployment: 'standard' });
  expect(load).toThrow(/credentials/);
  await expect(prepareLocalCodex(policyPath)).rejects.toThrow();
  write(consentPath, grant);
  for (const changed of [
    { trustedExecution: policy.trustedExecution.slice(0, 1) },
    { debugCredentials: { codex: { ...codex, HTTPS_PROXY: 'https://different.invalid' } } },
    { debugCredentials: { codex: { ...codex, CODEX_HOME: root } } },
  ]) {
    write(policyPath, { ...policy, ...changed });
    expect(load).toThrow(/consent/i);
  }
  write(policyPath, policy);
  const moved = join(root, 'other');
  mkdirSync(moved, { mode: 0o700 });
  write(join(moved, 'policy.json'), policy);
  write(join(moved, 'consent.json'), grant);
  expect(() => loadHostPolicy(join(moved, 'policy.json'))).toThrow(/consent/i);
  rmSync(consentPath);
  expect(() => cli()).toThrow(/interactive terminal/);
  expect(() => cli('--yes')).toThrow();
  for (const hours of ['0', '1.5', '721', '2e1', '0xff'])
    await expect(authorize(['--policy', policyPath, '--hours', hours])).rejects.toThrow(
      /whole hours/,
    );
  expect(() => readFileSync(consentPath)).toThrow();
  write(consentPath, grant);
  write(policyPath, { ...policy, trustedExecution: [] });
  expect(cli('--revoke')).toContain('Revoked');
  write(policyPath, policy);
  expect(load).toThrow(/revoked/);
}, 30000);

it('rejects non-private login files and symbolic links', async () => {
  const { policyPath, login } = await localFixture();
  const alias = `${login}.alias`;
  linkSync(login, alias);
  await expect(prepareLocalCodex(policyPath)).rejects.toThrow(/private/);
  rmSync(alias);
  chmodSync(login, 0o644);
  await expect(prepareLocalCodex(policyPath)).rejects.toThrow(/private/);
  rmSync(login);
  symlinkSync(policyPath, login);
  await expect(prepareLocalCodex(policyPath)).rejects.toThrow(/private/);
});

it('accepts only an explicit login and optional anonymous proxy for local Codex', async () => {
  const { policyPath, policy, codex, write } = await localFixture();
  const inspect = (credentials: unknown) => {
    write(policyPath, { ...policy, debugCredentials: credentials });
    return prepareLocalCodex(policyPath);
  };
  expect((await inspect({ codex: { CODEX_HOME: codex.CODEX_HOME } })).proxy).toBeUndefined();
  expect((await inspect({ codex })).proxy).toBe(codex.HTTPS_PROXY);
  for (const proxy of [
    'http://user@proxy.invalid',
    'https://proxy.invalid/a',
    'https://proxy.invalid?q',
    'https://proxy.invalid:',
    'https://p%72oxy.invalid',
    'https://proxy.invalid:0',
    'https://127.1',
    'http://0177.0.0.1',
    'http://proxy.invalid#',
    'file:///tmp',
    'bad',
    false,
  ]) {
    await expect(inspect({ codex: { ...codex, HTTPS_PROXY: proxy } })).rejects.toThrow();
  }
  for (const credentials of [
    { codex, agy: {} },
    { codex: { ...codex, OPENAI_API_KEY: 'unexpected' } },
    { codex: { CODEX_HOME: 'relative' } },
  ]) {
    await expect(inspect(credentials)).rejects.toThrow();
  }
});

// Exercise the real terminal prompt with a disposable policy and synthetic login.
function ownerTerminal(policy: string, answer: string) {
  const session = String.raw`import errno, os, pty, subprocess, sys
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
screen = b''
answered = False
# Keep draining the PTY after Enter. Waiting first can block a terminal writer on macOS.
while True:
    try:
        data = os.read(master, 4096)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        break
    if not data:
        break
    screen += data
    if not answered and b'Type AGREE to authorize local reuse:' in screen:
        answer = sys.argv[1]
        if answer == 'drift':
            with open(sys.argv[sys.argv.index('--policy') + 1], 'ab') as stream:
                stream.write(b' ')
            answer = 'AGREE'
        os.write(master, (answer + '\r').encode())
        answered = True
os.close(master)
status = child.wait()
(sys.stderr if status else sys.stdout).buffer.write(screen)
sys.exit(status)`;
  return execFileSync(
    hostPython(),
    [
      '-c',
      session,
      answer,
      process.execPath,
      standalone,
      'authorize',
      '--policy',
      policy,
      '--hours',
      '2',
    ],
    { timeout: 15000, encoding: 'utf8', stdio: 'pipe' },
  );
}

it('keeps per-step approvals and removes the temporary login across real CLI restarts', async () => {
  const { root, dataDir, policyPath, consentPath, codex, login, write, command, cli } =
    await localFixture();
  rmSync(consentPath);
  const executable = join(root, 'fixture-agent');
  writeFileSync(
    executable,
    `#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 'codex-cli 0.174.0'; exit 0; fi
test "$(cat "$CODEX_HOME/auth.json")" = '{"synthetic":"test-login"}'
test ! -f "$CODEX_HOME/config.toml"
test "$HTTPS_PROXY" = 'http://proxy.invalid:9000'
test -z "\${OPENAI_API_KEY-}"
echo fixture-stdout-private
echo fixture-stderr-private >&2
printf diagnosis > codex-last-message.txt
`,
    { mode: 0o700 },
  );
  writeFileSync(join(codex.CODEX_HOME, 'config.toml'), 'unrelated = true');
  const agent = {
    runner: 'codex',
    executable,
    prompt: 'Read the fixture.',
    permissions: 'read-only',
  };
  const config = join(root, 'input.json');
  const workflow = sampleConfig({
    template: 'bug-triage',
    input: { text: 'repro' },
    budget: { maxIterations: 1 },
    reproduce: { executable: '/bin/cp', args: ['{{input.source}}', '{{output.reproduction}}'] },
    diagnose: agent,
    fix: agent,
    verify: { executable: '/bin/test', args: ['-s', '{{input.candidate}}'] },
  });
  write(config, workflow);
  const nodes = bugTriageWorkflow.bind!(workflow.parameters, new TemplateAssets({}));
  write(policyPath, {
    deployment: 'unisolated',
    debugCredentials: { codex },
    trustedExecution: Object.values(nodes).map(node => ({
      runner: node.runner,
      nodeDigest: digest(node),
    })),
  });
  for (const [answer, reason] of [
    ['NO', /Authorization declined/],
    ['drift', /authorization changed during confirmation/],
  ] as const) {
    expect(() => ownerTerminal(policyPath, answer)).toThrow(reason);
    expect(() => readFileSync(consentPath)).toThrow();
  }
  const prompt = ownerTerminal(policyPath, 'AGREE');
  expect(prompt).toContain('Authorized until');
  expect(prompt).toContain(codex.HTTPS_PROXY);
  expect(prompt).not.toContain('test-login');
  const consent = JSON.parse(readFileSync(consentPath, 'utf8'));
  expect(consent.scope).toEqual(['agent']);
  expect(Date.parse(consent.expiresAt) - Date.parse(consent.acceptedAt)).toBeLessThanOrEqual(
    7200000,
  );
  const run = (action: string, ...args: string[]) =>
    command(bugTriageHost, dataDir, action, '--runner-executable', `codex=${executable}`, ...args);
  const approve = (id: string) => run('decide', '--approval', id, '--outcome', 'approve');
  const pending = run('run', '--config', config);
  expect(pending.approval.value).toMatchObject({ kind: 'agent_execution', step: 'diagnose' });
  expect(run('resume')).toEqual(pending);
  const review = approve(pending.approval.id);
  expect(review.approval.artifact?.digest).toBeTruthy();
  const fix = approve(review.approval.id);
  expect(fix.approval.value).toMatchObject({ kind: 'agent_execution', step: 'fix' });
  expect(readFileSync(login, 'utf8')).toBe('{"synthetic":"test-login"}');
  for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
    expect(entry.name).not.toBe('.adf-codex-home');
    if (!entry.isFile()) continue;
    expect(readFileSync(join(entry.parentPath, entry.name), 'utf8')).not.toMatch(
      /test-login|fixture-std(out|err)-private/,
    );
  }
  expect(cli('--revoke')).toContain('Revoked');
  expect(() => approve(fix.approval.id)).toThrow(/revoked/);
  rmSync(login);
  expect(run('status')).toEqual(fix);
  expect(run('cancel')).toMatchObject({ ...stamp, status: 'cancelled' });
}, 45000);

it.each(['pending', 'unknown', 'completed'])(
  'refuses to rebind a restored standard SDK store with task state %s',
  state => {
    const { root, policyPath, dataDir } = fixture();
    const database = join(root, 'standard.sqlite');
    const original = new ReceiptStore(database);
    const task = {
      key: 'export',
      inputDigest: digest('input'),
      manifestDigest: digest('controls'),
    };
    try {
      original.claimTask(task);
      if (state === 'unknown') original.markTaskUnknown(task);
      if (state === 'completed') original.finishTask(task, { status: 'succeeded' });
    } finally {
      original.close();
    }

    const grant = loadHostPolicy(policyPath);
    mkdirSync(dataDir, { mode: 0o700 });
    pinDeployment(grant, dataDir, true);
    const file = join(dataDir, 'receipts.sqlite');
    copyFileSync(database, file);
    const receipts = new ReceiptStore(file);
    const blobs = new BlobStore(dataDir);
    try {
      expect(() => new RunArchive('demo', receipts, blobs)).toThrow(/deployment/);
      expect(() =>
        createLocalWorker(createHostCompiler(blobs, {}), grant, blobs, receipts),
      ).toThrow(/deployment/);
      expect(receipts.artifactDescriptor(digest(['adf.worker-deployment/v1']))).toBeUndefined();
      expect(receipts.readTask(task)?.state).toBe(state);
    } finally {
      receipts.close();
    }
  },
);

it('keeps external LangGraph approvals, cancellation and run identity across standalone CLI restarts', () => {
  const { root, policyPath, dataDir, consentPath, consent, write, command, policy } = fixture();
  const cli = join(example, 'host.mjs');
  // Synthetic stand-in for a file the owner has approved for local processing only.
  const material = 'synthetic-private-fixture-v1';
  const source = join(root, 'fixture.txt');
  writeFileSync(source, material, { mode: 0o600 });
  const config = join(root, 'export.yaml');
  write(config, {
    template: 'text-export',
    revision: 'v1',
    budget: { maxIterations: 1 },
    input: { path: 'fixture.txt' },
  });
  const run = (dir: string) => command(cli, dir, 'run', '--config', config);
  const pending = run(dataDir);
  expect(() => command(standalone, dataDir, 'web')).toThrow(/standalone CLI/);
  expect(pending).toMatchObject({ ...stamp, status: 'waiting_approval' });
  expect(JSON.stringify(pending)).not.toContain(material);
  writeFileSync(source, 'synthetic-private-fixture-v2');
  expect(command(cli, dataDir, 'resume')).toEqual(pending);
  const decide = () =>
    command(cli, dataDir, 'decide', '--approval', pending.approval.id, '--outcome', 'approve');
  rmSync(consentPath);
  expect(decide).toThrow(/consent/i);
  write(consentPath, { ...consent, operator: 'different' });
  expect(decide).toThrow(/consent changed/);
  write(consentPath, consent);
  write(policyPath, policy);
  expect(decide).toThrow(/deployment/);
  const standard = join(root, 'standard');
  expect(run(standard)).not.toHaveProperty('deployment');
  write(policyPath, { ...policy, deployment: 'unisolated' });
  expect(() => command(cli, standard, 'resume')).toThrow(/deployment/);
  const completed = decide();
  expect(completed).toMatchObject({ ...stamp, status: 'verified' });
  expect(completed.executions.entries).toEqual(['completed']);
  expect(JSON.stringify(completed)).not.toContain(material);
  const blobs = new BlobStore(dataDir, [], true);
  expect(blobs.read(completed.outputs[0].ref.digest).toString()).toBe(material);
  expect(command(cli, dataDir, 'status')).toEqual(completed);
  const second = join(root, 'cancel');
  run(second);
  expect(command(cli, second, 'cancel')).toMatchObject({ ...stamp, status: 'cancelled' });
  write(policyPath, { ...policy, deployment: 'trusted-only', trustedBundles: [] });
  expect(() => command(cli, dataDir, 'resume')).toThrow(/Unsupported workflow deployment/);
  write(policyPath, { ...policy, deployment: 'unisolated' });
  const marker = join(dataDir, 'deployment.json');
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ ...stamp, consent, dataDir });
  const reopen = (directory: string, manifestDigest?: string) => {
    const receipts = new ReceiptStore(join(directory, 'receipts.sqlite'), true);
    try {
      return new RunArchive(
        pending.runId,
        receipts,
        new BlobStore(directory, [], true),
        manifestDigest,
      ).deployment;
    } finally {
      receipts.close();
    }
  };
  expect(reopen(standard)).toBe('standard');
  expect(reopen(dataDir)).toBe('unisolated');
  const manifestFile = join(dataDir, 'workflow-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const raw = readFileSync(marker, 'utf8');
  writeFileSync(join(standard, 'deployment.json'), raw, { mode: 0o600 });
  expect(() => reopen(standard)).toThrow(/deployment/);
  writeFileSync(marker, `${raw} `);
  expect(() => reopen(dataDir)).toThrow(/deployment/);
  rmSync(marker);
  expect(() => command(cli, dataDir, 'resume')).toThrow(/deployment/);
  expect(() => reopen(dataDir, digest(manifest))).toThrow(/deployment/);
  expect(() => reopen(dataDir)).toThrow(/deployment/);
  delete manifest.deploymentDigest;
  write(manifestFile, manifest);
  expect(() => reopen(dataDir, digest(manifest))).toThrow(/receipt/);
  rmSync(manifestFile);
  expect(() => reopen(dataDir)).toThrow(/deployment/);
}, 45000);

it.each(['codex', 'agy'])(
  'runs approved %s fixture through CLI, local worker and actual Candidate entry point',
  async runner => {
    const { root, policyPath, dataDir, consentPath, consent, write, command } = fixture();
    const executable = join(root, 'fixture-agent');
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = --version ]; then echo '${runner === 'codex' ? 'codex-cli 0.174.0' : '1.5.31'}'; exit 0; fi
printf sample > candidate
echo '{"status":"success"}'
`,
      { mode: 0o700 },
    );
    const verifier = `import json, os, pathlib, subprocess, sys
candidate, tests, expected, result = map(pathlib.Path, sys.argv[1:])
runner = os.environ["ADF_CANDIDATE_RUNNER"]
assert pathlib.Path(runner).name == "candidate-passthrough"
output = subprocess.check_output([runner, "cat", candidate.name])
assert output == expected.read_bytes()
result.write_text(json.dumps({"hardGatePassed":True,"metrics":{"size":len(output)}}))`;
    const workflow = {
      template: 'compiler-opt',
      input: { text: 'sample' },
      budget: { maxIterations: 1 },
      generator: { runner, executable, prompt: 'Copy the token.' },
      evalSpec: {
        metric: 'size',
        direction: 'minimize',
        aggregation: 'exact',
        verifierExecutable: hostPython(),
        toolchainVersion: 'fixture',
        compilerArgs: [],
        verifier: { text: verifier },
        testSet: { text: 'token' },
        referenceOutput: { text: 'sample' },
      },
    };
    const config = join(root, 'workflow.yaml');
    write(config, sampleConfig(workflow));
    const assets = new TemplateAssets({});
    const source = assets.entry(workflow.input);
    const nodes = compilerOptExecution(workflow, assets);
    const policy = {
      deployment: 'unisolated',
      trustedExecution: [
        nodes.prepareBaseline,
        nodes.generate,
        nodes.evaluate,
        nodes.consumeWinner,
      ].map(node => ({ runner: node.runner, nodeDigest: digest(node) })),
      trustedEvaluators: [nodes.evalSpec.manifest.verifierDigest],
      debugCredentials: {
        [runner]: {
          [runner === 'codex' ? 'OPENAI_API_KEY' : 'GOOGLE_API_KEY']: 'synthetic-noncredential',
        },
      },
    };
    write(policyPath, policy);
    const owner = { workflows, policyPath, dataDir, runners: { [runner]: { executable } } };
    if (runner === 'codex') {
      const dir = join(root, 'sdk');
      mkdirSync(dir, { mode: 0o700 });
      const grant = loadHostPolicy(policyPath);
      pinDeployment(grant, dir, true);
      const blobs = new BlobStore(dir);
      const receipts = new ReceiptStore(join(dir, 'receipts.sqlite'));
      try {
        for (const asset of assets.blobs.values()) await blobs.putBytes(asset.bytes, asset.digest);
        const local = createLocalWorker(
          createHostCompiler(blobs, owner.runners),
          grant,
          blobs,
          receipts,
          owner.runners,
        );
        const controlsDigest = digest('frozen controls');
        const worker = workflowWorker(local, receipts, blobs, 'trial', controlsDigest);
        await worker.recordIdentity(source);
        const checkpointer = new MemorySaver();
        const gate = {
          gateId: 'size',
          objectiveMetric: 'size',
          direction: 'minimize' as const,
          minImprovement: 1,
          evalSpecDigest: nodes.evalSpec.digest,
        };
        await expect(
          prepareCompilerHoldout({
            worker,
            blobs,
            source,
            nodes,
            gate,
            controlsDigest,
            checkpointer,
          }),
        ).rejects.toThrow(/standard deployment/);
        expect(receipts.launches('trial')).toEqual([]);
        expect(receipts.taskKeys()).toEqual([]);
        expect(Object.keys(checkpointer.storage)).toEqual([]);
        rmSync(join(dir, 'deployment.json'));
        expect(() => new RunArchive('trial', receipts, blobs, controlsDigest)).toThrow(
          /deployment/,
        );
      } finally {
        receipts.close();
      }
    }
    const run = () => executeWorkflowHost({ ...owner, action: 'run', config });
    await expect(
      executeWorkflowHost({ ...owner, action: 'run', config, expectedProfile: 'shared' }),
    ).rejects.toThrow(/Workspace profiles/);
    write(consentPath, { ...consent, scope: ['candidate'] });
    await expect(run()).rejects.toThrow(/Agent consent/);
    write(consentPath, { ...consent, scope: ['agent'] });
    await expect(run()).rejects.toThrow(/absent from the host policy/);
    write(consentPath, consent);
    if (!inspectIsolationCapabilities().agent.available) {
      write(policyPath, { ...policy, deployment: 'standard' });
      await expect(
        executeWorkflowHost({ ...owner, dataDir: join(root, 'isolated'), action: 'run', config }),
      ).rejects.toThrow(/isolation|Bubblewrap|bwrap/i);
      write(policyPath, policy);
    }
    const call = (action: string, ...args: string[]) =>
      command(
        fileURLToPath(new URL('../../../examples/compiler-opt/host.mjs', import.meta.url)),
        join(root, 'approved'),
        action,
        '--runner-executable',
        `${runner}=${executable}`,
        ...args,
      );
    const pending = call('run', '--config', config);
    expect(pending.approval.value).toMatchObject({ ...stamp, kind: 'agent_execution' });
    expect(pending.executions.entries).toEqual(['completed']);
    const approve = (id: string) => call('decide', '--approval', id, '--outcome', 'approve');
    expect(() => approve('wrong')).toThrow();
    expect(call('resume')).toEqual(pending);
    const script = readFileSync(executable);
    writeFileSync(executable, '# changed');
    expect(() => approve(pending.approval.id)).toThrow(/policy changed/);
    writeFileSync(executable, script);
    const done = approve(pending.approval.id);
    expect(done).toMatchObject({ ...stamp, status: 'verified' });
    expect(done.executions.entries).toEqual(Array(4).fill('completed'));
    expect(call('status')).toEqual(done);
    expect(
      await withCliArchive(
        { ...owner, dataDir: join(root, 'approved'), runId: done.runId },
        archive => archive.deployment,
        samples,
      ),
    ).toBe('unisolated');
  },
  40000,
);

it('binds a registered owner bridge to the live manifest and committed envelope, not the run name', async () => {
  const { root, policyPath, policy, write } = fixture();
  const config = join(root, 'bridge.yaml');
  const runId = 'fresh-owner-id';
  const node = copyNode('source', 'exported');
  const key = 'export/1';
  const state = Annotation.Root({ source: Annotation<ArtifactRef>() });
  let expectedDeployment = 'unisolated';
  const registration: RegisteredWorkflow = {
    id: 'owner-export',
    revision: 'v1',
    bind: () => ({ publish: node }),
    initial: ({ source }) => ({ source }),
    graph({ execute, resources }) {
      return new StateGraph(state)
        .addNode('publish', async ({ source }) => {
          const live = resources();
          expect(live.runId).toBe(runId);
          expect(live.archive.deployment).toBe(expectedDeployment);
          const result = await execute({ role: 'publish', key, inputs: { source } });
          const saved = live.archive.committed(key, node.runner);
          expect(saved.attemptId).toBe(result.attemptId);
          expect(saved.envelopeDigest).toBe(result.envelopeDigest);
          expect(live.archive.context(saved.attemptId)).toMatchObject({
            manifestDigest: live.manifestDigest,
            nodeDigest: digest(node),
            role: 'publish',
          });
          return {};
        })
        .addEdge(START, 'publish')
        .addEdge('publish', END);
    },
    complete: () => ({ status: 'verified', outputs: [{ role: 'publish', key, port: 'exported' }] }),
  };
  write(config, {
    template: registration.id,
    revision: registration.revision,
    budget: { maxIterations: 1 },
    input: { text: 'public export' },
  });
  const workflows = new WorkflowRegistry([registration]);
  const profiles = join(root, 'profiles.json');
  write(profiles, { demo: { config, policy: policyPath } });
  const workspace = new Workspace(join(root, 'workspace'), profiles, true, workflows);
  expect(workspace.profile('demo').config).toBe(config);
  await expect(workspace.write(writer => writer.submit('demo', 'attempt'))).rejects.toThrow(
    /Workspace profiles/,
  );
  const owner = { dataDir: join(root, 'bridge'), policyPath, runId };
  const run = (dataDir: string) =>
    executeWorkflowHost({ ...owner, dataDir, action: 'run', config, workflows });
  expect(await run(owner.dataDir)).toMatchObject({ ...stamp, status: 'verified' });
  const read = (dataDir: string) =>
    withCliArchive(
      { ...owner, dataDir },
      archive => {
        const saved = archive.committed(key, node.runner);
        return {
          envelope: saved.envelopeDigest,
          manifest: archive.context(saved.attemptId)?.manifestDigest,
        };
      },
      [registration],
    );
  const first = await read(owner.dataDir);
  await expect(
    withCliArchive({ ...owner, runId: 'historical-id' }, () => true, [registration]),
  ).rejects.toThrow();
  const second = join(root, 'another');
  write(policyPath, { ...policy, deployment: 'unisolated' });
  await run(second);
  const next = await read(second);
  expect(next.manifest).not.toBe(first.manifest);
  // Equal execution envelopes do not make two deployment directories interchangeable.
  expect(next.envelope).toBe(first.envelope);
  expectedDeployment = 'standard';
  write(policyPath, policy);
  const standard = join(root, 'standard');
  await run(standard);
  const control = await read(standard);
  expect(control.envelope).not.toBe(first.envelope);
  expect(control.manifest).not.toBe(first.manifest);
});
