import { describe, expect, it } from 'vitest';
import { parseCli } from '../src/legacy-entry.js';

describe('CLI parameter contract', () => {
  it('maps control commands and explicit credential-free repository paths', () => {
    const parsed = parseCli([
      'retry',
      '--run-id',
      'run',
      '--failed-attempt-id',
      'attempt',
      '--target-activation-id',
      'activation',
      '--idempotency-key',
      'key',
      '--repo',
      'source=/tmp/repo',
      '--data-dir',
      '/tmp/adf',
      '--json',
    ]);
    expect(parsed.method).toBe('retry_step');
    expect(parsed.params).toStrictEqual({
      runId: 'run',
      failedAttemptId: 'attempt',
      targetActivationId: 'activation',
      idempotencyKey: 'key',
      actorId: 'cli',
    });
    expect(parsed.driverArgs).toStrictEqual([
      '--data-dir',
      '/tmp/adf',
      '--repo',
      'source=/tmp/repo',
    ]);
  });

  it('retains production fork mode for protocol rejection', () => {
    const parsed = parseCli([
      'fork',
      '--run-mode',
      'production',
      '--source-run-id',
      'source',
      '--new-run-id',
      'fork',
      '--checkpoint-id',
      'checkpoint',
    ]);
    expect(parsed.method).toBe('fork');
    expect(parsed.params.runMode).toBe('production');
  });
});

it('owns a pure stdio channel and proxies a competing CLI to the same driver', async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createInterface } = await import('node:readline');
  const { fileURLToPath } = await import('node:url');
  const directory = mkdtempSync(join(tmpdir(), 'adf-cli-'));
  const bin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
  const child = spawn(process.execPath, [bin, 'serve-stdio', '--data-dir', directory]);
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 'adf.rpc/v1',
          irVersions: ['wf.ir/v1'],
          clientInfo: { name: 'cli-test', version: '1', language: 'typescript' },
        },
      })}\n`,
    );
    const response = await lines.next();
    expect(JSON.parse(response.value!)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { capabilities: { durableExecution: true } },
    });
    const result = execFileSync(
      process.execPath,
      [bin, 'inspect', '--data-dir', directory, '--json'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(result)).toStrictEqual({ runs: [] });
    const rejected = spawn(process.execPath, [
      bin,
      'fork',
      '--data-dir',
      directory,
      '--source-run-id',
      'source',
      '--new-run-id',
      'fork',
      '--checkpoint-id',
      'checkpoint',
      '--run-mode',
      'production',
      '--json',
    ]);
    let stderr = '';
    rejected.stderr.on('data', chunk => {
      stderr += String(chunk);
    });
    const code = await new Promise<number | null>(resolve => rejected.once('close', resolve));
    expect(code).toBe(1);
    expect(stderr).toContain('production_fork_not_supported');
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'inspect', params: {} })}\n`,
    );
    expect(JSON.parse((await lines.next()).value!)).toStrictEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { runs: [] },
    });
  } finally {
    child.stdin.end();
    expect(await exited).toBe(0);
    rmSync(directory, { recursive: true, force: true });
  }
}, 15000);

it('runs, previews, submits, forks, reads events and cancels through durable CLI calls', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { bundleFor, router } = await import('../../runtime/tests/fixtures/workflow.js');
  const bin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'adf-cli-flow-'));
  const invoke = (command: string, params: Record<string, unknown>) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [bin, command, '--data-dir', directory, '--params', JSON.stringify(params), '--json'],
        { encoding: 'utf8' },
      ),
    );
  try {
    const workflow = bundleFor({ first: router(undefined, 'auto'), second: router() });
    const source = invoke('run', {
      runId: 'source',
      bundle: workflow,
      parameters: { route: { score: 12 } },
      idempotencyKey: 'run',
    });
    expect(source.status).toBe('running');
    const inspected = invoke('inspect', { runId: 'source' });
    const activation = source.waitingReasons[0].activationId;
    const preview = invoke('preview', {
      mode: 'activation',
      runId: 'source',
      targetActivationId: activation,
    });
    expect(preview.status).toBe('compiled');
    const checkpointId = Object.values(
      inspected.checkpoints as Record<string, { checkpointId: string; resumable: boolean }>,
    ).find(checkpoint => checkpoint.resumable)!.checkpointId;
    const fork = invoke('fork', {
      newRunId: 'debug',
      sourceRunId: 'source',
      checkpointId,
      draftBundle: workflow,
      idempotencyKey: 'fork',
    });
    expect(fork.runId).toBe('debug');
    expect(
      invoke('submit', {
        runId: 'source',
        targetActivationId: activation,
        expectedEnvelopeDigest: preview.envelopeDigest,
        idempotencyKey: 'submit',
      }).status,
    ).toBe('completed');
    const page = invoke('events', { runId: 'source', afterEventSeq: 0 });
    expect(page.events[0].kind).toBe('RunInitialized');
    expect(invoke('cancel', { runId: 'debug', idempotencyKey: 'cancel' }).status).toBe('cancelled');
    for (const sourceRunId of ['source', 'debug']) {
      const rejected = spawnSync(
        process.execPath,
        [
          bin,
          'fork',
          '--data-dir',
          directory,
          '--params',
          JSON.stringify({
            newRunId: 'blocked',
            sourceRunId,
            checkpointId,
            draftBundle: workflow,
            idempotencyKey: 'rejected',
            runMode: 'production',
          }),
          '--json',
        ],
        { encoding: 'utf8' },
      );
      expect(rejected.status).toBe(1);
      expect(JSON.parse(rejected.stderr).code).toBe(-32021);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20000);

it('routes gate, retry, abort-iteration and recovery recheck commands end to end', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { bundleFor, router } = await import('../../runtime/tests/fixtures/workflow.js');
  const { bundle, edge, graph } = await import('../../../fixtures/templates/kernel.js');
  const bin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'adf-cli-control-'));
  const invoke = (command: string, params: Record<string, unknown>) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [bin, command, '--data-dir', directory, '--params', JSON.stringify(params), '--json'],
        { encoding: 'utf8' },
      ),
    );
  try {
    const gateBundle = bundleFor({
      gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] },
    });
    invoke('run', { runId: 'gate', bundle: gateBundle });
    const gate = invoke('inspect', { runId: 'gate' }).openGates[0];
    expect(
      invoke('gate', {
        runId: 'gate',
        decisionId: 'decision',
        gateInstanceId: gate.gateInstanceId,
        bindingDigest: gate.bindingDigest,
        outcome: 'pass',
      }).status,
    ).toBe('completed');
    const failing = router(
      { ...router().config, source: { kind: 'parameter', path: ['missing'] } },
      'auto',
    );
    invoke('run', { runId: 'retry', bundle: bundleFor({ route: failing }) });
    const failed = invoke('inspect', { runId: 'retry' });
    const failedAttemptId = failed.trajectory.attempts[0].attemptId;
    const targetActivationId = failed.waitingReasons[0].activationId;
    invoke('retry', { runId: 'retry', failedAttemptId, targetActivationId });
    expect(invoke('inspect', { runId: 'retry' }).trajectory.attempts).toHaveLength(2);
    const bodyBundle = bundleFor();
    const body = bodyBundle.graphs[bodyBundle.entry]!;
    const loop = {
      kind: 'loop' as const,
      bodyGraphDigest: bodyBundle.entry,
      inputMap: {},
      carry: {},
      budget: { maxIterations: 1 },
      continueOutcomes: ['done'],
      stopOutcomes: [],
      selection: { kind: 'last_or_early_exit' as const, outputMaps: { budget_exhausted: {} } },
    };
    const root = graph('loop', { loop }, [
      edge('loop', 'budget_exhausted', 'done', true),
      edge('loop', 'aborted_exhausted', 'done', true),
    ]);
    invoke('run', { runId: 'loop', bundle: bundle(root, body) });
    const loopState = invoke('inspect', { runId: 'loop' });
    const iteration = Object.values(
      loopState.frames as Record<
        string,
        { iteration?: number; frameInstanceId: string; status: string }
      >,
    ).find(frame => frame.iteration === 1 && frame.status === 'active')!;
    expect(
      invoke('abort-iteration', {
        runId: 'loop',
        expectedIterationFrameId: iteration.frameInstanceId,
      }).status,
    ).toBe('completed');
    const rejected = spawnSync(
      process.execPath,
      [
        bin,
        'recheck-recovery',
        '--data-dir',
        directory,
        '--run-id',
        'retry',
        '--attempt-id',
        failedAttemptId,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    expect(rejected.status).toBe(1);
    expect(JSON.parse(rejected.stderr).code).toBe(-32012);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20000);

it('distinguishes trusted host repository mapping from frozen Run repositories, including @file', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'adf-cli-repos-'));
  try {
    const baseline = { source: { repoId: 'source', baseCommit: 'a'.repeat(40) } };
    const path = join(directory, 'repositories.json');
    writeFileSync(path, JSON.stringify(baseline));
    const parsed = parseCli([
      'run',
      '--data-dir',
      directory,
      '--run-id',
      'run',
      '--repo',
      'source=/tmp/trusted-source',
      '--repositories',
      `@${path}`,
    ]);
    expect(parsed.params.repositories).toStrictEqual(baseline);
    expect(parsed.driverArgs).toStrictEqual([
      '--data-dir',
      directory,
      '--repo',
      'source=/tmp/trusted-source',
    ]);
    expect(
      parseCli(['run', '--repositories', JSON.stringify(baseline)]).params.repositories,
    ).toStrictEqual(baseline);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('passes both repository flags through an actual CLI Run and records the frozen baseline', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { router } = await import('../../runtime/tests/fixtures/workflow.js');
  const { bundle, edge, graph } = await import('../../../fixtures/templates/kernel.js');
  const directory = mkdtempSync(join(tmpdir(), 'adf-cli-repos-'));
  const source = join(directory, 'source');
  const dataDir = join(directory, 'data');
  mkdirSync(source);
  const bin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
  try {
    const git = (...args: string[]) =>
      execFileSync('/usr/bin/git', ['-C', source, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('init');
    writeFileSync(join(source, 'file'), 'content');
    git('add', 'file');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
    const commit = git('rev-parse', 'HEAD');
    const baseline = { repo: { repoId: 'repo', baseCommit: commit } };
    const baselinePath = join(directory, 'repositories.json');
    writeFileSync(baselinePath, JSON.stringify(baseline));
    const workflow = bundle(
      graph(
        'repo',
        { route: router() },
        [edge('route', 'pass', 'done', true), edge('route', 'reject', 'done', true)],
        { done: { outputs: {} } },
        { repo: { kind: 'git-ref' } },
      ),
    );
    const artifacts = {
      repo: {
        id: 'entry',
        version: 1,
        digest: commit,
        kind: 'git-ref',
        producerAttemptId: null,
        parents: [],
        gitRef: { repoId: 'repo', baseCommit: commit, headCommit: commit },
      },
    };
    const args = ['--data-dir', dataDir, '--repo', `repo=${source}`, '--json'];
    const created = JSON.parse(
      execFileSync(
        process.execPath,
        [
          bin,
          'run',
          ...args,
          '--run-id',
          'repo-run',
          '--bundle',
          JSON.stringify(workflow),
          '--entry-artifacts',
          JSON.stringify(artifacts),
          '--repositories',
          `@${baselinePath}`,
        ],
        { encoding: 'utf8' },
      ),
    );
    expect(created.accepted).toBe(true);
    const events = JSON.parse(
      execFileSync(process.execPath, [bin, 'events', ...args, '--run-id', 'repo-run'], {
        encoding: 'utf8',
      }),
    );
    expect(events.events[0].baseline.repositories).toStrictEqual(baseline);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15000);

it('recommends a valid reject decision for a nested reject-only Gate in the inspect summary', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { computeGraphDigest } = await import('@adf/kernel');
  const { bundle, edge, graph } = await import('../../../fixtures/templates/kernel.js');
  const bin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'adf-cli-reject-only-'));
  const invoke = (command: string, params: Record<string, unknown>, machine = false) =>
    execFileSync(
      process.execPath,
      [
        bin,
        command,
        '--data-dir',
        directory,
        '--params',
        JSON.stringify(params),
        ...(machine ? ['--json'] : []),
      ],
      { encoding: 'utf8' },
    );
  try {
    const child = graph(
      'reject-only-child',
      { gate: { kind: 'gate', inputs: {}, outcomes: ['reject'] } },
      [edge('gate', 'reject', 'done', true)],
    );
    const root = graph(
      'root',
      {
        review: {
          kind: 'call',
          graphDigest: computeGraphDigest(child),
          inputMap: {},
          outputMaps: { done: {} },
        },
      },
      [edge('review', 'done', 'done', true)],
    );
    const runId = 'reject-only';
    invoke('run', { runId, bundle: bundle(root, child) }, true);
    const human = invoke('inspect', { runId });
    const gate = JSON.parse(invoke('inspect', { runId }, true)).openGates[0];
    expect(human).toContain(`Human gate: ${gate.gateInstanceId} (reject)`);
    const recommendation = human.split('\n').find(line => line.startsWith('Next: adf gate '))!;
    expect(recommendation).toContain('--outcome reject');
    expect(recommendation).not.toContain('--outcome pass');
    const accepted = JSON.parse(
      invoke(
        'gate',
        {
          runId,
          gateInstanceId: gate.gateInstanceId,
          bindingDigest: gate.bindingDigest,
          decisionId: 'reject',
          outcome: 'reject',
        },
        true,
      ),
    );
    expect(accepted.status).toBe('completed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15000);
