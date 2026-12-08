import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ActionIntent, RunFactsProjection } from '@adf/kernel';
import type {
  ManagedProcessResult,
  ManagedProcessSpec,
  PluginExecuteResult,
} from '@adf/plugin-sdk';
import type { Compiler } from '../compiler.js';
import type { BlobStore } from '../storage/blob-store.js';
import { FileLock } from '../storage/owner-lock.js';
import type { RuntimeAssets } from '../storage/runtime-assets.js';
import type { ExecutionRow, SqliteStore } from '../storage/sqlite-store.js';
import { createCapabilities, workspaceFile } from './capabilities.js';
import { isolatedCodexCommand, requireCodexDebugCredentials } from './codex-toolchain.js';
import { decideRecovery } from './recovery.js';
import {
  groupAbsent,
  groupStopped,
  Supervisor,
  type SupervisorCommand,
  type SupervisorMarker,
  stopSupervisor,
  verifySupervisor,
} from './supervisor.js';
import {
  createWorkspace,
  requireDebugIsolation,
  type Workspace,
  workspacePath,
} from './workspace.js';

export type StartIntent = Extract<ActionIntent, { kind: 'start' }>;

function markerOf(row: ExecutionRow): SupervisorMarker | undefined {
  if (!row.supervisor_marker) {
    return undefined;
  }
  try {
    const marker = JSON.parse(row.supervisor_marker) as SupervisorMarker;
    return Number.isSafeInteger(marker.pid) &&
      marker.pid > 1 &&
      marker.pgid === marker.pid &&
      typeof marker.startTime === 'string' &&
      marker.launchToken === row.launch_token &&
      marker.lockPath === join(row.workspace_path ?? '', '.adf-supervisor.lock')
      ? marker
      : undefined;
  } catch {
    return undefined;
  }
}

function readResult(row: ExecutionRow): ManagedProcessResult | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(row.workspace_path!, '.adf-supervisor-result.json'), 'utf8'),
    ) as ManagedProcessResult & { launchToken: string; error?: string };
    if (
      raw.launchToken !== row.launch_token ||
      raw.error ||
      !(raw.exitCode === null || Number.isInteger(raw.exitCode)) ||
      !(raw.signal === null || typeof raw.signal === 'string') ||
      typeof raw.timedOut !== 'boolean' ||
      !Number.isFinite(raw.durationMs) ||
      typeof raw.stdoutPreview !== 'string' ||
      typeof raw.stderrPreview !== 'string'
    ) {
      return undefined;
    }
    return raw;
  } catch {
    return undefined;
  }
}

function unreleased(row: ExecutionRow): boolean {
  if (row.supervisor_marker || row.pgid !== null || row.supervisor_pid !== null) {
    return false;
  }
  const lockPath = row.workspace_path && join(row.workspace_path, '.adf-supervisor.lock');
  if (!lockPath || !existsSync(lockPath)) {
    return true;
  }
  try {
    const probe = FileLock.tryAcquire(lockPath, false);
    if (!probe) {
      return false;
    }
    probe.release();
    return !existsSync(join(row.workspace_path!, '.adf-supervisor-result.json'));
  } catch {
    return false;
  }
}

function persistedGroupAbsent(row: ExecutionRow): boolean {
  return (
    row.pgid !== null &&
    row.workspace_path !== null &&
    groupAbsent(row.pgid, join(row.workspace_path, '.adf-supervisor.lock'), row.launch_token)
  );
}

export interface ExternalOutcome {
  readonly result: PluginExecuteResult;
  readonly unknown?: boolean;
}

const unknownResult: ExternalOutcome = {
  result: { status: 'failed', error: 'external_effect_unknown' },
  unknown: true,
};

export class ExternalExecution {
  private readonly active = new Map<string, AbortController>();
  private readonly supervisors = new Map<string, Supervisor>();
  private readonly runningCommands = new Set<string>();
  constructor(
    private readonly store: SqliteStore,
    private readonly compiler: Compiler,
    private readonly blobs: BlobStore,
    private readonly assets: RuntimeAssets,
    private readonly graceMs: number,
    private readonly debugCredentials: Readonly<Record<string, string>> = {},
  ) {}

  private key(facts: RunFactsProjection, intent: StartIntent): string {
    return JSON.stringify([facts.runId, intent.attemptId]);
  }

  private row(facts: RunFactsProjection, intent: StartIntent): ExecutionRow {
    return this.store.execution(facts.runId, intent.attemptId)!;
  }

  private candidateEnvironment(
    workspace: Workspace,
    spec: ManagedProcessSpec,
    debug: boolean,
  ): Record<string, string> {
    if (!spec.candidateBuildRelative) {
      return {};
    }
    const build = workspaceFile(workspace.path, spec.candidateBuildRelative);
    mkdirSync(join(build, '.tmp'), { mode: 0o700, recursive: true });
    const environment = {
      ADF_CANDIDATE_RUNNER: fileURLToPath(new URL('../../dist/candidate-runner', import.meta.url)),
      ADF_CANDIDATE_BUILD_DIR: build,
      ...(debug ? { ADF_CANDIDATE_STRICT_READ: '1' } : {}),
    };
    // An unavailable sandbox is infrastructure failure, never a candidate compile failure.
    execFileSync(environment.ADF_CANDIDATE_RUNNER, ['/usr/bin/true'], {
      env: { ...workspace.env, ...environment },
      stdio: 'ignore',
    });
    return environment;
  }

  private commandFor(
    facts: RunFactsProjection,
    workspace: Workspace,
    spec: ManagedProcessSpec,
    codex: boolean,
  ): SupervisorCommand {
    if (
      spec.extraEnv &&
      Object.keys(spec.extraEnv).some(name => !['LANG', 'LC_ALL', 'TZ'].includes(name))
    ) {
      throw new Error('Environment variable not permitted');
    }
    const debug = facts.baseline.runMode === 'debug';
    const { CODEX_HOME, ...credentials } = this.debugCredentials;
    const codexHome = join(workspace.path, '.adf-codex-home');
    if (debug && codex) {
      requireCodexDebugCredentials(this.debugCredentials);
      mkdirSync(codexHome, { mode: 0o700 });
      if (CODEX_HOME) {
        const auth = join(codexHome, 'auth.json');
        copyFileSync(join(CODEX_HOME, 'auth.json'), auth);
        chmodSync(auth, 0o600);
      }
    }
    const executable = codex
      ? this.compiler.trustedCodexExecutables.resolve(spec.executable)
      : spec.executable;
    const command =
      debug && codex
        ? isolatedCodexCommand(executable, spec.args, workspace.path)
        : { executable, args: spec.args };
    return {
      ...command,
      cwd: spec.cwdRelative ? workspaceFile(workspace.path, spec.cwdRelative) : workspace.path,
      env: {
        ...workspace.env,
        ...this.candidateEnvironment(workspace, spec, debug),
        ...spec.extraEnv,
        ...(debug ? credentials : {}),
        ...(debug && codex ? { CODEX_HOME: codexHome } : {}),
      },
      graceMs: this.graceMs,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      ...(spec.stdoutRelativePath
        ? { stdoutPath: workspaceFile(workspace.path, spec.stdoutRelativePath, true) }
        : {}),
      ...(spec.stderrRelativePath
        ? { stderrPath: workspaceFile(workspace.path, spec.stderrRelativePath, true) }
        : {}),
    };
  }

  private async openSession(
    facts: RunFactsProjection,
    intent: StartIntent,
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<Supervisor> {
    const row = this.row(facts, intent);
    const supervisor = await Supervisor.prepare(workspace.path, row.launch_token);
    try {
      if (signal.aborted || !this.store.launch(facts.runId, intent.attemptId, supervisor.marker)) {
        throw new Error('Execution fenced before GO');
      }
      this.supervisors.set(this.key(facts, intent), supervisor);
      supervisor.releaseGo();
      return supervisor;
    } catch (error) {
      supervisor.abandon();
      await supervisor.exited;
      throw error;
    }
  }

  private async runProcess(
    facts: RunFactsProjection,
    intent: StartIntent,
    workspace: Workspace,
    spec: ManagedProcessSpec,
    signal: AbortSignal,
  ): Promise<ManagedProcessResult> {
    const key = this.key(facts, intent);
    if (this.runningCommands.has(key)) {
      throw new Error('Managed commands must be awaited sequentially');
    }
    this.runningCommands.add(key);
    try {
      const row = this.row(facts, intent);
      if (signal.aborted || row.stop_fence || !['preparing', 'launched'].includes(row.phase)) {
        throw new Error('Execution no longer eligible');
      }
      requireDebugIsolation(
        facts.baseline.runMode,
        intent.envelope.toolPermissions?.trustedExecution === true,
      );
      const command = this.commandFor(
        facts,
        workspace,
        spec,
        intent.envelope.plugin.id === 'codex',
      );
      const supervisor =
        this.supervisors.get(this.key(facts, intent)) ??
        (await this.openSession(facts, intent, workspace, signal));
      // Recheck immediately before sending the command, including subsequent commands.
      if (signal.aborted || this.row(facts, intent).stop_fence) {
        throw new Error('Execution fenced before command');
      }
      const result = await supervisor.run(command);
      if (result.timedOut) {
        this.store.markExternalUnknown(facts.runId, intent.attemptId);
      }
      return result;
    } finally {
      this.runningCommands.delete(key);
    }
  }

  private async finishSession(facts: RunFactsProjection, intent: StartIntent): Promise<void> {
    const key = this.key(facts, intent);
    const supervisor = this.supervisors.get(key);
    if (supervisor) {
      try {
        await supervisor.finish();
      } finally {
        this.supervisors.delete(key);
      }
    }
  }

  private clearCodexCredentials(intent: StartIntent, row: ExecutionRow): void {
    if (intent.envelope.plugin.id === 'codex' && row.workspace_path) {
      rmSync(join(row.workspace_path, '.adf-codex-home'), { recursive: true, force: true });
    }
  }

  async execute(
    facts: RunFactsProjection,
    intent: StartIntent,
  ): Promise<ExternalOutcome | undefined> {
    const controller = new AbortController();
    const key = this.key(facts, intent);
    this.active.set(key, controller);
    try {
      const seq = facts.attempts[intent.attemptId]!.createdSeq;
      const expected = workspacePath(this.blobs.dataDir, facts.runId, seq);
      if (!this.store.workspace(facts.runId, intent.attemptId, expected)) {
        return undefined;
      }
      const workspace = createWorkspace(this.blobs.dataDir, facts.runId, seq);
      const capabilities = createCapabilities(
        facts,
        intent.attemptId,
        workspace,
        this.blobs,
        this.assets,
        controller.signal,
        spec => this.runProcess(facts, intent, workspace, spec, controller.signal),
      );
      const result = await this.compiler.registry
        .get(intent.envelope.plugin)
        .execute(intent.envelope, capabilities);
      await this.finishSession(facts, intent);
      const row = this.row(facts, intent);
      if (row.stop_fence) {
        return undefined;
      }
      const marker = markerOf(row);
      if (row.supervisor_marker && (!marker || !groupStopped(marker))) {
        this.store.isolate(facts.runId, intent.attemptId, 'Group stop proof unavailable');
        return undefined;
      }
      this.clearCodexCredentials(intent, row);
      return { result };
    } catch (error) {
      try {
        await this.finishSession(facts, intent);
      } catch {
        // The durable proof check below decides whether the result may be committed.
      }
      const row = this.row(facts, intent);
      if (row.stop_fence) {
        return undefined;
      }
      const marker = markerOf(row);
      if (row.supervisor_marker && (!marker || !groupStopped(marker))) {
        this.store.isolate(facts.runId, intent.attemptId, 'Group stop proof unavailable');
        return undefined;
      }
      this.clearCodexCredentials(intent, row);
      return { result: { status: 'failed', error: String(error) }, unknown: !!marker };
    } finally {
      this.active.delete(key);
    }
  }

  async stop(facts: RunFactsProjection, intent: StartIntent): Promise<boolean> {
    const controller = this.active.get(this.key(facts, intent));
    controller?.abort();
    let row = this.row(facts, intent);
    let marker = markerOf(row);
    if (marker && !(await stopSupervisor(marker, this.graceMs))) {
      return false;
    }
    while (this.active.has(this.key(facts, intent))) {
      await setTimeout(25);
    }
    row = this.row(facts, intent);
    marker = markerOf(row);
    if (marker) {
      this.store.markExternalUnknown(facts.runId, intent.attemptId);
      if (!groupStopped(marker)) {
        return false;
      }
      this.clearCodexCredentials(intent, row);
      return true;
    }
    if (persistedGroupAbsent(row)) {
      this.store.markExternalUnknown(facts.runId, intent.attemptId);
      this.clearCodexCredentials(intent, row);
      return true;
    }
    const stopped = unreleased(row);
    if (stopped) {
      this.clearCodexCredentials(intent, row);
    }
    return stopped;
  }

  private resetBeforeLaunch(
    facts: RunFactsProjection,
    intent: StartIntent,
    row: ExecutionRow,
  ): 'restart' | undefined {
    const expected = workspacePath(
      this.blobs.dataDir,
      facts.runId,
      facts.attempts[intent.attemptId]!.createdSeq,
    );
    if (row.workspace_path && row.workspace_path !== expected) {
      return undefined;
    }
    if (existsSync(expected)) {
      if (
        realpathSync(dirname(expected)) !== dirname(expected) ||
        !unreleased({ ...row, workspace_path: expected })
      ) {
        return undefined;
      }
      rmSync(expected, { recursive: true, force: true });
    }
    this.store.resetUnreleased(facts.runId, intent.attemptId);
    return 'restart';
  }

  private stagedResult(row: ExecutionRow): ExternalOutcome {
    try {
      const result = JSON.parse(row.staged_result_json!) as PluginExecuteResult;
      return result.status === 'succeeded' ||
        (result.status === 'failed' && typeof result.error === 'string')
        ? { result }
        : unknownResult;
    } catch {
      return unknownResult;
    }
  }

  private async collectRecovered(
    facts: RunFactsProjection,
    intent: StartIntent,
    row: ExecutionRow,
  ): Promise<ExternalOutcome> {
    const processResult = readResult(row);
    const plugin = this.compiler.registry.get(intent.envelope.plugin);
    if (
      !processResult ||
      !plugin.collectResult ||
      !row.workspace_path ||
      row.phase === 'needs_recovery'
    ) {
      return unknownResult;
    }
    try {
      const capabilities = createCapabilities(
        facts,
        intent.attemptId,
        { path: row.workspace_path, env: {} },
        this.blobs,
        this.assets,
        new AbortController().signal,
        async () => {
          throw new Error('Recovery cannot launch');
        },
        true,
      );
      const result = await plugin.collectResult(intent.envelope, processResult, capabilities);
      return { result, ...(result.status === 'failed' ? { unknown: true } : {}) };
    } catch {
      return unknownResult;
    }
  }

  private async recoverStopped(
    facts: RunFactsProjection,
    intent: StartIntent,
    row: ExecutionRow,
  ): Promise<ExternalOutcome | undefined> {
    const processResult = readResult(row);
    const plugin = this.compiler.registry.get(intent.envelope.plugin);
    const decision = decideRecovery({
      kind: row.execution_kind,
      phase: row.phase,
      kernelStatus: facts.attempts[intent.attemptId]?.status ?? 'missing',
      stopFence: Boolean(row.stop_fence),
      neverReleased: false,
      stopped: true,
      completeResult: Boolean(
        row.staged_result_json ||
          (processResult && plugin.collectResult && row.phase !== 'needs_recovery'),
      ),
      verifiedSupervisor: false,
    });
    if (decision.action === 'report_unknown_failure') {
      return unknownResult;
    }
    if (decision.action !== 'report_result') {
      return undefined;
    }
    return row.staged_result_json
      ? this.stagedResult(row)
      : this.collectRecovered(facts, intent, row);
  }

  async recover(
    facts: RunFactsProjection,
    intent: StartIntent,
    wait: boolean,
  ): Promise<ExternalOutcome | 'restart' | undefined> {
    let row = this.row(facts, intent);
    if (row.stop_fence) {
      return undefined;
    }
    if (row.phase === 'result_staged' && row.staged_result_json && unreleased(row)) {
      const staged = this.stagedResult(row);
      return staged.result.status === 'failed' && !staged.unknown ? staged : undefined;
    }
    const initial = decideRecovery({
      kind: row.execution_kind,
      phase: row.phase,
      kernelStatus: facts.attempts[intent.attemptId]?.status ?? 'missing',
      stopFence: false,
      neverReleased: ['queued', 'preparing'].includes(row.phase) && unreleased(row),
      stopped: false,
      completeResult: false,
      verifiedSupervisor: false,
    });
    if (initial.action === 'recompute') {
      return this.resetBeforeLaunch(facts, intent, row);
    }
    const marker = markerOf(row);
    if (!marker) {
      return persistedGroupAbsent(row) || (row.phase === 'needs_recovery' && unreleased(row))
        ? unknownResult
        : undefined;
    }
    if (wait) {
      while (verifySupervisor(marker)) {
        await setTimeout(50);
      }
    }
    row = this.row(facts, intent);
    if (row.stop_fence || !groupStopped(marker)) {
      return undefined;
    }
    this.clearCodexCredentials(intent, row);
    return this.recoverStopped(facts, intent, row);
  }

  isLive(row: ExecutionRow): boolean {
    const marker = markerOf(row);
    return !!marker && verifySupervisor(marker);
  }
}
