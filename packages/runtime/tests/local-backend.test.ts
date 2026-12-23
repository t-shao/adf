import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest, type ExecStepNode } from '@adf/kernel';
import { expect, it } from 'vitest';
import { Compiler } from '../src/compiler.js';
import { hostPython } from '../src/execution/host-tools.js';
import { RunArchive } from '../src/host/archive.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { loadHostPolicy } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { FileLock } from '../src/storage/owner-lock.js';
import { ReceiptStore } from '../src/storage/receipt-store.js';
import { createLocalWorker } from '../src/worker/local-backend.js';
import { TaskWorker } from '../src/worker/task-worker.js';
import type {
  BackendTask,
  Cancellation,
  ExecutionBackend,
  SuccessfulResult,
  TaskEvidence,
  WorkerPort,
} from '../src/worker/worker-port.js';

it('reuses one stock supervised process after losing its result before the receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-supervised-'));
  const database = join(dir, 'workflow.sqlite');
  let store = new ReceiptStore(database);
  try {
    const source = await makeFixture(dir);
    const first = createLocalWorker(source.compiler, source.policy, source.blobs, store);
    const finish = store.finishProcess.bind(store);
    store.finishProcess = () => {
      throw new Error('simulate result handoff loss');
    };
    await expect(first.executeStep(source.request)).rejects.toThrow('simulate result handoff loss');
    store.finishProcess = finish;
    const digest = computeCanonicalDigest([
      'adf.task/v1',
      source.request.runId,
      source.request.key,
    ]);
    const attemptId = `attempt-${digest}`;
    const before = store.execution(source.request.runId, attemptId);
    expect(before?.phase).toBe('launched');
    expect(before?.supervisor_marker).toBeTruthy();
    store.close();

    store = new ReceiptStore(database);
    const next = createLocalWorker(source.compiler, source.policy, source.blobs, store);
    const archive = new RunArchive(source.request.runId, store, source.blobs);
    expect(archive.context(attemptId)).toMatchObject({
      role: source.request.role,
      nodeDigest: computeCanonicalDigest(source.request.node),
      manifestDigest: source.request.manifestDigest,
    });
    expect(() => archive.attempt(attemptId)).toThrow();
    await expect(next.queryStep(source.request)).resolves.toMatchObject({
      state: 'not_confirmed',
      attemptId,
    });
    const result = await next.recoverStep(source.request);
    expect(result.outcome).toBe('ok');
    expect(result.attemptId).toBe(attemptId);
    expect(source.blobs.read(result.outputs.result!.digest).toString()).toBe('fixture:hello');
    const ref = archive.attempt(attemptId).ref('result');
    expect(archive.open(ref, 32).toString()).toBe('fixture:hello');
    expect(archive.attempts()).toMatchObject([{ attemptId, state: 'completed' }]);
    await expect(next.executeStep(source.request)).resolves.toEqual(result);
    expect(store.execution(source.request.runId, attemptId)).toMatchObject({
      phase: 'succeeded',
      launch_token: before?.launch_token,
      supervisor_marker: before?.supervisor_marker,
    });
    await expect(
      next.executeStep({ ...source.request, manifestDigest: 'f'.repeat(64) }),
    ).rejects.toThrow(/binding conflict/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

async function makeFixture(dir: string, fail = false) {
  const blobs = new BlobStore(dir);
  const { digest } = await blobs.putBytes(Buffer.from('hello'));
  const compiler = new Compiler(new PluginRegistry(), blobs);
  const node: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    inputs: { source: { kind: 'file', required: true } },
    outputs: { result: { kind: 'file' } },
    outcomes: ['ok'],
    config: {
      executable: hostPython(),
      args: [
        '-I',
        '-c',
        fail
          ? 'raise SystemExit(1)'
          : 'from pathlib import Path; import sys; p=Path(sys.argv[2]); p.open("x").write("fixture:"+Path(sys.argv[1]).read_text())',
        '{{input.source}}',
        '{{output.result}}',
      ],
      inputFiles: { source: 'source.txt' },
      outputSpecs: { result: { kind: 'file', relativePath: 'result.txt' } },
      successOutcome: 'ok',
      timeoutMs: 5000,
    },
  };
  const policyPath = join(dir, 'owner-policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: [{ runner: node.runner, nodeDigest: computeCanonicalDigest(node) }],
    }),
  );
  return {
    blobs,
    compiler,
    policy: loadHostPolicy(policyPath),
    request: {
      runId: 'supervisor-fixture',
      key: 'one-copy',
      manifestDigest: 'a'.repeat(64),
      node,
      role: 'reproduce',
      inputs: {
        source: {
          id: 'source',
          version: 1,
          digest,
          kind: 'file' as const,
          producerAttemptId: null,
          parents: [],
        },
      },
    },
  };
}

// Test-only queue. Never runs a command or claims OS isolation evidence.
class FixtureQueue implements ExecutionBackend {
  submissions = 0;
  stopped = false;
  private cancellation: Cancellation | undefined;
  private evidence: TaskEvidence | undefined;
  private attemptId: string | undefined;
  constructor(
    private readonly runId: string,
    private readonly digest: string,
  ) {}

  assertReady(runner: ExecStepNode['runner']) {
    if (runner.id !== 'shell-exec' || runner.version !== 1)
      throw new Error('Fixture supports shell data only');
  }
  async inspect(runId: string, attemptId: string) {
    return runId === this.runId && this.attemptId === attemptId ? this.evidence : undefined;
  }
  async queryRun(runId: string) {
    if (runId !== this.runId) throw new Error('Unknown fixture run');
    return {
      cancellation: this.cancellation,
      executions: { truncated: false, entries: this.evidence ? [this.evidence.state] : [] },
    };
  }
  async cancelRun(runId: string) {
    if (runId !== this.runId) throw new Error('Unknown fixture run');
    this.cancellation = this.stopped ? 'cancelled' : 'cancel_needs_recovery';
    return this.cancellation;
  }
  async submit(task: BackendTask, validate: (result: SuccessfulResult) => void) {
    if (this.evidence || this.cancellation || task.runId !== this.runId)
      throw new Error('Unexpected submission');
    this.submissions++;
    this.attemptId = task.attemptId;
    this.evidence = {
      state: 'needs_recovery',
      bindingDigest: computeCanonicalDigest(task.binding),
      envelopeDigest: task.envelope.envelopeDigest,
      runner: task.envelope.plugin,
    };
    if (this.stopped) await this.reconcile(task, validate);
  }
  async reconcile(task: BackendTask, validate: (result: SuccessfulResult) => void) {
    const evidence = await this.inspect(task.runId, task.attemptId);
    if (
      !evidence ||
      this.cancellation ||
      evidence.bindingDigest !== computeCanonicalDigest(task.binding)
    )
      throw new Error('Unbound fixture task');
    if (!this.stopped) return;
    const result: SuccessfulResult = {
      status: 'succeeded',
      outcome: 'ok',
      outputs: {
        result: {
          id: 'fixture-no-os',
          kind: 'file',
          version: 1,
          digest: this.digest,
          producerAttemptId: task.attemptId,
          parents: [],
        },
      },
    };
    validate(result);
    this.evidence = { ...evidence, state: 'completed', result };
  }
}

async function contractFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-backend-contract-'));
  const source = await makeFixture(dir);
  const store = new ReceiptStore(join(dir, 'receipts.sqlite'));
  const { digest } = await source.blobs.putBytes(Buffer.from('fixture-no-os'));
  const queue = new FixtureQueue(source.request.runId, digest);
  return {
    request: source.request,
    queue,
    worker: (kind: string): WorkerPort =>
      kind === 'local'
        ? createLocalWorker(source.compiler, source.policy, source.blobs, store)
        : new TaskWorker(source.compiler, source.policy, source.blobs, queue),
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it.each(['local', 'fixture-queue'])(
  '%s binds requests, queries without dispatch and fences cancelled runs',
  async kind => {
    const fixture = await contractFixture();
    try {
      const { request, queue } = fixture;
      const worker = fixture.worker(kind);
      await expect(worker.queryStep(request)).resolves.toEqual({ state: 'absent' });
      await expect(worker.recoverStep(request)).rejects.toThrow(/absent/);
      expect((await worker.queryRun(request.runId)).executions.entries).toEqual([]);
      queue.stopped = true;
      const result = await worker.executeStep(request);
      const reopened = fixture.worker(kind);
      expect(await reopened.queryStep(request)).toMatchObject({
        state: 'completed',
        attemptId: result.attemptId,
      });
      await expect(reopened.recoverStep(request)).resolves.toEqual(result);
      await expect(reopened.executeStep(request)).resolves.toEqual(result);
      for (const changed of [
        { role: 'other' },
        { manifestDigest: 'b'.repeat(64) },
        { expectedEnvelopeDigest: 'c'.repeat(64) },
      ]) {
        await expect(reopened.queryStep({ ...request, ...changed })).rejects.toThrow();
        await expect(reopened.executeStep({ ...request, ...changed })).rejects.toThrow();
      }
      expect((await worker.queryRun(request.runId)).executions.entries).toEqual(['completed']);
      expect(await worker.cancelRun(request.runId)).toBe('cancelled');
      expect(await reopened.cancelRun(request.runId)).toBe('cancelled');
      await expect(worker.recoverStep(request)).rejects.toThrow(/fenced/);
      await expect(worker.executeStep({ ...request, key: 'next' })).rejects.toThrow(/fenced/);
      expect((await worker.queryStep(request)).state).toBe('completed');
    } finally {
      fixture.close();
    }
  },
);

it('reconciles a queued task after lost acknowledgement without another submission', async () => {
  const fixture = await contractFixture();
  try {
    const { request, queue } = fixture;
    const worker = fixture.worker('fixture-queue');
    await expect(worker.executeStep(request)).rejects.toThrow(/reconciliation/);
    expect((await worker.queryStep(request)).state).toBe('needs_recovery');
    await expect(worker.executeStep(request)).rejects.toThrow(/reconciliation/);
    queue.stopped = true;
    expect((await fixture.worker('fixture-queue').recoverStep(request)).outcome).toBe('ok');
    expect(queue.submissions).toBe(1);
  } finally {
    fixture.close();
  }
});

it('keeps the cancellation fence until the backend confirms all writers stopped', async () => {
  const fixture = await contractFixture();
  try {
    const { request, queue } = fixture;
    const worker = fixture.worker('fixture-queue');
    await expect(worker.executeStep(request)).rejects.toThrow(/reconciliation/);
    expect(await worker.cancelRun(request.runId)).toBe('cancel_needs_recovery');
    await expect(worker.recoverStep(request)).rejects.toThrow(/fenced/);
    queue.stopped = true;
    expect(await worker.cancelRun(request.runId)).toBe('cancelled');
    expect(queue.submissions).toBe(1);
  } finally {
    fixture.close();
  }
});

it('refuses a second local slot and keeps the fence until the worker lock is released', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-local-slot-'));
  const store = new ReceiptStore(join(dir, 'receipts.sqlite'));
  try {
    const { compiler, policy, blobs, request } = await makeFixture(dir);
    const worker = createLocalWorker(compiler, policy, blobs, store);
    const lock = FileLock.tryAcquire(join(dir, 'worker.lock'));
    if (!lock) throw new Error('Fixture lock unavailable');
    try {
      await expect(worker.executeStep(request)).rejects.toThrow(/slot/);
      expect(await worker.queryStep(request)).toEqual({ state: 'absent' });
      expect(await worker.cancelRun(request.runId)).toBe('cancel_needs_recovery');
    } finally {
      lock.release();
    }
    await expect(worker.executeStep(request)).rejects.toThrow(/fenced/);
    expect(await worker.cancelRun(request.runId)).toBe('cancelled');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('records confirmed failure without retrying the command on recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-confirmed-failure-'));
  const store = new ReceiptStore(join(dir, 'receipts.sqlite'));
  try {
    const { compiler, policy, blobs, request } = await makeFixture(dir, true);
    const worker = createLocalWorker(compiler, policy, blobs, store);
    await expect(worker.executeStep(request)).rejects.toThrow(/attempt failed/);
    expect((await worker.queryStep(request)).state).toBe('failed');
    await expect(worker.recoverStep(request)).rejects.toThrow(/terminal/);
    await expect(worker.executeStep(request)).rejects.toThrow(/terminal/);
    expect((await worker.queryRun(request.runId)).executions.entries).toEqual(['failed']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
