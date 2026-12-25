import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { expect, it, vi } from 'vitest';
import { Compiler } from '../src/compiler.js';
import { AGY_HOME, prepareAgyHome } from '../src/execution/agy-toolchain.js';
import { observeAgyTranscript } from '../src/execution/agy-transcript.js';
import { agentWorkPath } from '../src/execution/workspace.js';
import { RunArchive } from '../src/host/archive.js';
import { readDevelopmentTrajectory } from '../src/host/trajectory.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { loadHostPolicy } from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { ReceiptStore } from '../src/storage/receipt-store.js';
import { taskIdentity } from '../src/worker/identity.js';
import { createLocalWorker } from '../src/worker/local-backend.js';

const conversation = '11111111-1111-4111-8111-111111111111';
const transcript = [
  '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"synthetic prompt"}',
  '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"private-mark"}',
  '',
].join('\n');
const codexStream = [
  '{"type":"thread.started","thread_id":"test"}',
  '{"type":"item.completed","item":{"type":"agent_message","text":"private-mark"}}',
  '{"type":"turn.completed","usage":{"output_tokens":3}}',
  '',
].join('\n');
const sha256 = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

type Mode =
  | 'success'
  | 'failed'
  | 'empty'
  | 'oversize'
  | 'cancel'
  | 'timeout'
  | 'off'
  | 'denied'
  | 'interrupted';

function fixture(
  id: 'agy' | 'codex',
  mode: Mode | 'login-failed' | 'login-cancel' | 'missing-log',
  allow = true,
  browser?: 'host' | 'task' | 'both',
  profile?: { task?: string; host?: string },
) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-trajectory-'));
  const executable = join(dir, id);
  const canary = join(dir, 'host-only');
  writeFileSync(canary, 'isolated');
  const capture = mode !== 'off';
  const runner = { id, version: 1 };
  const output = id === 'codex' ? codexStream : mode === 'empty' ? '' : transcript;
  const status = mode === 'failed' || mode === 'empty' ? 'ERROR' : 'SUCCESS';
  const terminal = {
    conversation_id: conversation,
    status,
    response: 'terminal-only',
    ...(mode === 'interrupted' && { finished_reason: 'interrupted' }),
  };
  const agyRun = `
logdir="$HOME/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs"
mkdir -p "$logdir"
log="$logdir/transcript_full.jsonl"
${mode === 'oversize' ? 'dd if=/dev/zero bs=65536 count=257 2>/dev/null > "$log"; echo >> "$log"' : ''}
printf '%s' '${output}' >> "$log"
${mode === 'missing-log' ? 'mv "$log" "$logdir/transcript.jsonl"' : ''}
printf '{"event":"init","conversation_id":"${conversation}","init":{"cwd":"%s"}}\\n' "$PWD"
${mode === 'cancel' || mode === 'timeout' ? '' : `echo '{"event":"result","result":${JSON.stringify(terminal)}}'`}
`;
  const flags = id === 'codex' ? '--json' : `--output-format ${capture ? 'stream-json' : 'json'}`;
  // Benign CLI fixture only. The real supervisor, admission, OS sandbox and receipts run here.
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${id === 'codex' ? 'codex-cli 0.174.0' : '1.5.31'}"; exit 0; fi
if [ "$1" = login ]; then
  if [ "$#" = 1 ]; then
    test -z "$AGY_AUTH" && test "$HOME" = "$AGY_HOME" && test "$HOME" = "$XDG_CONFIG_HOME" || exit 15
    if [ -x /usr/bin/security ] && /usr/bin/security help >/dev/null 2>&1; then exit 19; fi
    echo private-auth-marker
    echo private-auth-marker >&2
    touch "$HOME/signed-in"
    ${mode === 'login-cancel' ? 'exec sleep 20' : ''}
    exit ${mode === 'login-failed' ? 1 : 0}
  fi
  test "$2" = --status || exit 16
  ${browser ? 'test -f "$HOME/signed-in" && touch "$HOME/checked" || exit 17' : ''}
  echo private-auth-marker
  exit ${mode === 'denied' ? 1 : 0}
fi
${browser ? 'test -f "$HOME/checked" || exit 18' : ''}
case "$*" in *"${flags}"*) ;; *) exit 11 ;; esac
if cat "${canary}" >/dev/null 2>&1; then exit 12; fi
if touch .adf-supervisor-stream 2>/dev/null && [ -f .adf-supervisor.lock ]; then exit 13; fi
${id === 'agy' ? 'case "$*" in *"--sandbox"*) ;; *) exit 14 ;; esac' : ''}
${id === 'codex' ? `printf '%s' '${output}'` : capture ? agyRun : `echo '{"status":"SUCCESS","response":"ok"}'`}
printf 'private-stderr-marker' >&2
printf 'compiled' > candidate
${mode === 'cancel' || mode === 'timeout' ? 'exec sleep 20' : ''}
`,
    { mode: 0o700 },
  );
  const node: ExecStepNode = {
    kind: 'exec',
    runner,
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate: { kind: 'file' } },
    outcomes: ['ok'],
    config: {
      executable,
      instructions: 'synthetic prompt',
      ...(capture && { trajectory: 'development' }),
      ...((browser === 'task' || browser === 'both') && { browserLogin: true }),
      ...(profile?.task && { loginProfile: profile.task }),
      ...(mode === 'timeout' && { timeoutMs: 1000 }),
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate' } },
      successOutcome: 'ok',
    },
  };
  const path = join(dir, 'policy.json');
  const agyCredentials =
    browser === 'both' || browser === 'host'
      ? { AGY_AUTH: 'browser' }
      : { GEMINI_API_KEY: 'synthetic' };
  const credentials = profile?.host
    ? { AGY_AUTH: 'profile', AGY_PROFILE: profile.host }
    : id === 'agy'
      ? agyCredentials
      : { OPENAI_API_KEY: 'synthetic' };
  writeFileSync(
    path,
    JSON.stringify({
      ...(allow && { allowDevelopmentTrajectories: true }),
      trustedExecution: [{ runner, nodeDigest: digest(node) }],
      debugCredentials: { [id]: credentials },
    }),
    { mode: 0o600 },
  );
  const policy = loadHostPolicy(path);
  const blobs = new BlobStore(dir);
  const compiler = new Compiler(new PluginRegistry(), blobs, {
    toolchains: { [id]: { executables: [executable] } },
  });
  const receipts = new ReceiptStore(join(dir, 'receipts.sqlite'));
  const openWorker = (store: ReceiptStore) =>
    createLocalWorker(compiler, policy, blobs, store, { [id]: { executable } });
  const worker = openWorker(receipts);
  const runId = 'trajectory-fixture';
  const request = {
    runId,
    key: 'generate',
    role: 'generate',
    manifestDigest: digest('manifest'),
    node,
    inputs: {},
  };
  const { attemptId } = taskIdentity(runId, request.key);
  const archive = new RunArchive(runId, receipts, blobs, request.manifestDigest);
  const approved = () => ({
    ...request,
    expectedEnvelopeDigest: worker.previewEnvelopeDigest(request),
  });
  const close = () => {
    receipts.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    worker,
    openWorker,
    request,
    archive,
    attemptId,
    approved,
    close,
    dir,
    blobs,
    receipts,
    runId,
    output,
    policy,
  };
}

it('reads only a uniquely bound, regular AGY transcript within the disposable home', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-native-agy-')));
  const receive = vi.fn();
  const source = (id = conversation, cwd = root, resultId = conversation) => {
    const start = { event: 'init', conversation_id: id, init: { cwd } };
    const result = { event: 'result', result: { conversation_id: resultId, status: 'SUCCESS' } };
    return observeAgyTranscript(
      root,
      Buffer.from(JSON.stringify(start)),
      Buffer.from(JSON.stringify(result)),
      receive,
    );
  };
  const home = join(root, AGY_HOME);
  const relative = join('brain', conversation, '.system_generated', 'logs');
  const dir = join(home, '.gemini/antigravity-cli', relative);
  const file = join(dir, 'transcript_full.jsonl');
  const other = join(root, 'other');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(other, 'never-read');
    expect(() => source()).toThrow();
    symlinkSync(other, file);
    expect(() => source()).toThrow();
    rmSync(file);
    linkSync(other, file);
    expect(() => source()).toThrow();
    rmSync(file);
    writeFileSync(file, transcript);
    expect(() => source('../other')).toThrow();
    expect(() => source(conversation, other)).toThrow();
    expect(() => source(conversation, root, '22222222-2222-4222-8222-222222222222')).toThrow();
    const duplicate = join(home, relative);
    mkdirSync(duplicate, { recursive: true });
    writeFileSync(join(duplicate, 'transcript_full.jsonl'), 'ambiguous');
    expect(() => source()).toThrow();
    rmSync(duplicate, { recursive: true });
    truncateSync(file, 257 * 1024 * 1024);
    expect(() => source()).toThrow();
    expect(receive).not.toHaveBeenCalled();
    writeFileSync(file, transcript);
    expect(source()).toMatchObject({ nativeStatus: 'SUCCESS', nativeSessionId: conversation });
    expect(receive).toHaveBeenCalledExactlyOnceWith(Buffer.from(transcript));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('[os-agent] never substitutes CLI control output or compact logs for a missing transcript', async () => {
  const task = fixture('agy', 'missing-log', true, 'both');
  try {
    const request = task.approved();
    const result = await task.worker.executeStep(request);
    expect(result.outcome).toBe('ok');
    await expect(task.worker.recoverStep(request)).resolves.toEqual(result);
    expect(task.archive.trajectorySource(task.attemptId)).toEqual({ status: 'unavailable' });
    expect(task.archive.attempts()).toHaveLength(1);
  } finally {
    task.close();
  }
}, 25000);

it('keeps browser, profile and legacy AGY credentials separate', () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-agy-home-'));
  try {
    for (const invalid of [
      { AGY_AUTH: 'other' },
      { AGY_AUTH: 'system' },
      { AGY_AUTH: 'system', GEMINI_API_KEY: 'fixture' },
      { AGY_AUTH: 'browser', AGY_HOME: root },
      { AGY_AUTH: 'profile' },
      { AGY_PROFILE: conversation },
      { AGY_AUTH: 'profile', AGY_PROFILE: root },
      { AGY_AUTH: 'browser', AGY_PROFILE: conversation },
      { AGY_AUTH: 'profile', AGY_PROFILE: conversation, AGY_HOME: root },
      { AGY_AUTH: 'profile', AGY_PROFILE: conversation, GEMINI_API_KEY: 'fixture' },
      { AGY_AUTH: 'gemini', GEMINI_API_KEY: 'fixture' },
    ])
      expect(() => prepareAgyHome(root, invalid, true)).toThrow(/explicit debug credentials/);
    const env = prepareAgyHome(root, { GEMINI_API_KEY: 'fixture' }, true);
    expect(env).not.toHaveProperty('AGY_AUTH');
    expect(env.GEMINI_API_KEY).toBe('fixture');
    const settings = join(root, AGY_HOME, '.gemini/antigravity-cli/settings.json');
    expect(existsSync(settings)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not infer permission from a trusted runner or a trusted node alone', () => {
  const task = fixture('agy', 'success', false);
  try {
    expect(task.policy.allowsExecutionNode?.(task.request.node, task.blobs)).toBe(false);
    expect(task.archive.attempts()).toEqual([]);
  } finally {
    task.close();
  }
});

it.each([
  { host: conversation },
  { task: conversation },
  { task: conversation, host: '21111111-1111-4111-8111-111111111111' },
])('[os-agent] requires the same AGY profile in task and host policy (%j)', profile => {
  const task = fixture('agy', 'success', true, undefined, profile);
  try {
    expect(task.approved).toThrow(/matching task and host grants/);
    expect(task.archive.attempts()).toEqual([]);
  } finally {
    task.close();
  }
});

it.skipIf(process.platform !== 'darwin')(
  '[os-agent] refuses an unsigned AGY before claiming a profile attempt',
  async () => {
    const task = fixture('agy', 'success', true, undefined, {
      task: conversation,
      host: conversation,
    });
    try {
      await expect(task.worker.executeStep(task.approved())).rejects.toThrow(
        /AGY profile unavailable/,
      );
      expect(task.archive.attempts()).toEqual([]);
      expect(existsSync(join(task.dir, 'workspaces'))).toBe(false);
    } finally {
      task.close();
    }
  },
);

it.each(['host', 'task'] as const)(
  '[os-agent] refuses browser login with only a %s grant',
  grant => {
    const task = fixture('agy', 'success', true, grant);
    try {
      expect(task.approved).toThrow(/matching task and host grants/);
      expect(task.archive.attempts()).toEqual([]);
    } finally {
      task.close();
    }
  },
);

it.each(['success', 'login-failed', 'denied', 'login-cancel'] as const)(
  '[os-agent] confines browser login to one AGY attempt (%s)',
  async mode => {
    const task = fixture('agy', mode, true, 'both');
    const { worker, archive, receipts, runId, attemptId } = task;
    const roots = () => {
      const path = receipts.execution(runId, attemptId)?.workspace_path;
      return path ? [path, agentWorkPath(path)] : [];
    };
    try {
      const request = task.approved();
      const operation = worker.executeStep(request);
      if (mode === 'success') {
        const result = await operation;
        await expect(worker.recoverStep(request)).resolves.toEqual(result);
        expect(archive.trajectorySource(attemptId)).toMatchObject({
          status: 'captured',
          raw: Buffer.from(task.output),
        });
      } else {
        if (mode === 'login-cancel') {
          const pending = operation.catch(() => undefined);
          await vi.waitFor(
            () => {
              expect(roots().some(root => existsSync(join(root, AGY_HOME, 'signed-in')))).toBe(
                true,
              );
            },
            { timeout: 8000 },
          );
          await worker.cancelRun(runId);
          await pending;
          expect(await worker.cancelRun(runId)).toBe('cancelled');
        } else {
          await expect(operation).rejects.toThrow(/agy_process_failed/);
        }
        await expect(worker.recoverStep(request)).rejects.toThrow();
        expect(archive.trajectorySource(attemptId).status).toBe('unavailable');
        expect(roots().some(root => existsSync(join(root, 'candidate')))).toBe(false);
      }
      expect(archive.attempts()).toHaveLength(1);
      expect(roots().some(root => existsSync(join(root, AGY_HOME)))).toBe(false);
      const [root] = roots();
      for (const file of [
        '.adf-stdout',
        '.adf-stderr',
        '.adf-stdout-1',
        '.adf-stderr-1',
        '.adf-supervisor-result.json',
      ]) {
        const path = join(root!, file);
        if (existsSync(path))
          expect(readFileSync(path, 'utf8')).not.toContain('private-auth-marker');
      }
      expect(JSON.stringify(receipts.execution(runId, attemptId))).not.toContain(
        'private-auth-marker',
      );
    } finally {
      task.close();
    }
  },
  30000,
);

it.each(['codex', 'agy'] as const)(
  '[os-agent] binds the complete %s stream once and recovers without relaunch',
  async id => {
    const task = fixture(id, 'success');
    const { worker, request, archive, attemptId, blobs, receipts, runId, dir } = task;
    try {
      const approved = task.approved();
      await expect(worker.executeStep(request)).rejects.toThrow(/approved envelope/);
      const result = await worker.executeStep(approved);
      expect(result.attemptId).toBe(attemptId);
      const source = archive.trajectorySource(attemptId);
      expect(source.status).toBe('captured');
      if (source.status !== 'captured') throw new Error('Missing capture');
      expect(source.raw).toEqual(Buffer.from(task.output));
      if (id === 'agy') {
        expect(source.evidence).toMatchObject({
          format: 'antigravity-cli',
          nativeSessionId: conversation,
          nativeStatus: 'SUCCESS',
        });
        expect(source.raw.toString()).not.toContain('terminal-only');
      }
      expect(source.prompt).toContain('synthetic prompt');
      expect(source.evidence).toMatchObject({
        runId,
        attemptId,
        role: 'generate',
        partition: 'development',
        runner: request.node.runner,
        envelopeDigest: approved.expectedEnvelopeDigest,
        digest: sha256(task.output),
        promptDigest: sha256(source.prompt!),
        bytes: Buffer.byteLength(task.output),
        state: 'completed',
      });
      expect(source.evidence.durationMs).toBeGreaterThan(0);
      expect(archive.session(attemptId)).toBeUndefined();
      const sealed = join(
        dir,
        'blobs',
        'sha256',
        source.evidence.digest.slice(0, 2),
        source.evidence.digest,
      );
      expect(statSync(sealed).mode & 0o077).toBe(0);
      const row = receipts.execution(runId, attemptId)!;
      const workspace = row.workspace_path!;
      for (const file of [
        '.adf-supervisor-stream',
        '.adf-supervisor-observation.json',
        '.adf-agy-result.json',
      ])
        expect(existsSync(join(workspace, file))).toBe(false);
      expect(readFileSync(join(workspace, '.adf-supervisor-result.json'), 'utf8')).not.toContain(
        'private-mark',
      );
      expect(JSON.stringify(row)).not.toContain('private-mark');
      expect(readFileSync(join(workspace, '.adf-stderr'), 'utf8')).toEqual('');
      expect(() =>
        new RunArchive('different', receipts, blobs).trajectorySource(attemptId),
      ).toThrow();
      expect(() =>
        new RunArchive(runId, receipts, blobs, digest('other')).trajectorySource(attemptId),
      ).toThrow();
      expect(
        readDevelopmentTrajectory(archive, attemptId, { python: join(dir, 'missing') }),
      ).toEqual({ status: 'sdk_unavailable' });
      expect(() =>
        readDevelopmentTrajectory(archive, attemptId, {
          python: join(dir, 'missing'),
          evaluationAttemptId: attemptId,
        }),
      ).toThrow();
      await expect(worker.recoverStep(approved)).resolves.toEqual(result);
      expect(archive.trajectorySource(attemptId)).toEqual(source);
      expect(archive.attempts()).toHaveLength(1);
      writeFileSync(sealed, Buffer.alloc(source.raw.length));
      expect(() => archive.trajectorySource(attemptId)).toThrow();
      rmSync(sealed);
      expect(() => archive.trajectorySource(attemptId)).toThrow();
    } finally {
      task.close();
    }
  },
  25000,
);

it.each(['agy', 'codex'] as const)(
  '[os-agent] reopens %s after losing the handoff between stop and task commit',
  async id => {
    const task = fixture(id, 'success');
    const { worker, receipts, archive, attemptId, runId, dir, openWorker } = task;
    let reopened: ReceiptStore | undefined;
    try {
      const approved = task.approved();
      // Exercise recovery on either side of indexing the supervisor's seal.
      if (id === 'agy') {
        vi.spyOn(receipts, 'recordArtifact').mockImplementationOnce(() => {
          throw new Error('interrupted observation index');
        });
      }
      vi.spyOn(receipts, 'finishProcess').mockImplementationOnce(() => {
        throw new Error('lost result handoff');
      });
      await expect(worker.executeStep(approved)).rejects.toThrow('lost result handoff');
      const before = receipts.execution(runId, attemptId)!;
      expect(before.phase).toBe('launched');
      expect(archive.trajectorySource(attemptId).status).toBe(
        id === 'agy' ? 'unavailable' : 'captured',
      );
      reopened = new ReceiptStore(join(dir, 'receipts.sqlite'));
      const next = openWorker(reopened);
      const result = await next.recoverStep(approved);
      expect(result.attemptId).toBe(attemptId);
      await expect(next.recoverStep(approved)).resolves.toEqual(result);
      expect(archive.attempts()).toHaveLength(1);
      expect(reopened.execution(runId, attemptId)?.supervisor_marker).toBe(
        before.supervisor_marker,
      );
      expect(archive.trajectorySource(attemptId)).toMatchObject({
        status: 'captured',
        raw: Buffer.from(task.output),
        evidence: { state: 'completed', digest: sha256(task.output) },
      });
      for (const name of [
        '.adf-supervisor-stream',
        '.adf-supervisor-observation.json',
        '.adf-agy-result.json',
      ]) {
        expect(existsSync(join(before.workspace_path!, name))).toBe(false);
      }
    } finally {
      reopened?.close();
      task.close();
    }
  },
  25000,
);

it.each(['off', 'failed', 'interrupted', 'empty', 'oversize', 'timeout'] as const)(
  '[os-agent] keeps AGY capture %s separate from task success',
  async mode => {
    const task = fixture('agy', mode);
    const { worker, archive, attemptId } = task;
    try {
      const operation = worker.executeStep(task.approved());
      if (mode === 'failed' || mode === 'interrupted' || mode === 'empty')
        await expect(operation).rejects.toThrow(/agy_invalid_result/);
      else if (mode === 'timeout') await expect(operation).rejects.toThrow(/reconciliation/);
      else await expect(operation).resolves.toMatchObject({ outcome: 'ok' });
      const source = archive.trajectorySource(attemptId);
      if (mode === 'failed' || mode === 'interrupted' || mode === 'timeout') {
        expect(source).toMatchObject({
          status: 'captured',
          evidence: {
            state: mode === 'timeout' ? 'needs_recovery' : 'failed',
            ...(mode === 'interrupted' && { nativeStatus: 'INTERRUPTED' }),
            timedOut: mode === 'timeout',
            digest: sha256(task.output),
          },
        });
      } else if (mode === 'off') expect(source).toEqual({ status: 'not_captured' });
      else if (mode === 'empty')
        expect(source).toMatchObject({
          status: 'empty',
          bytes: 0,
          digest: sha256(''),
          evidence: { attemptId, state: 'failed' },
        });
      else
        expect(source).toMatchObject({
          status: 'oversize',
          bytes: 257 * 65536 + 1 + Buffer.byteLength(task.output),
          evidence: { attemptId, state: 'completed' },
          digest: createHash('sha256')
            .update(Buffer.alloc(257 * 65536))
            .update('\n')
            .update(task.output)
            .digest('hex'),
        });
      if (source.status !== 'captured') {
        expect(source).not.toHaveProperty('raw');
        expect(source).not.toHaveProperty('prompt');
      }
      expect(JSON.stringify(archive.attempts())).not.toContain('private-mark');
    } finally {
      task.close();
    }
  },
  25000,
);

it('[os-agent] archives a stopped attempt only after cancellation has fenced the writers', async () => {
  const task = fixture('agy', 'cancel');
  const { worker, archive, receipts, runId, attemptId } = task;
  try {
    const pending = worker.executeStep(task.approved()).catch(() => undefined);
    await vi.waitFor(
      () => {
        const workspace = receipts.execution(runId, attemptId)?.workspace_path;
        expect(
          workspace &&
            [workspace, agentWorkPath(workspace)].some(path => existsSync(join(path, 'candidate'))),
        ).toBe(true);
      },
      { timeout: 8000 },
    );
    expect(archive.trajectorySource(attemptId).status).toBe('unavailable');
    await worker.cancelRun(runId);
    await pending;
    expect(await worker.cancelRun(runId)).toBe('cancelled');
    expect(archive.trajectorySource(attemptId)).toMatchObject({
      status: 'captured',
      evidence: { state: 'stopped', digest: sha256(task.output) },
    });
    expect(archive.attempts()).toHaveLength(1);
  } finally {
    task.close();
  }
}, 30000);
