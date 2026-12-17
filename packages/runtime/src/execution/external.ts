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
import type { ActionIntent, CompiledEnvelope } from '@adf/kernel';
import {
  MAX_MANAGED_STDIN_BYTES,
  type ManagedProcessResult,
  type ManagedProcessSpec,
  type PluginExecuteResult,
} from '@adf/plugin-sdk';
import type { Compiler } from '../compiler.js';
import type { AdapterDebugCredentials } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import { FileLock } from '../storage/owner-lock.js';
import {
  AGY_HOME,
  AGY_RESULT,
  AGY_RESULT_LIMIT,
  isolatedAgyCommand,
  stageAgyHome,
} from './agy-toolchain.js';
import {
  createCapabilities,
  type ExecutionAssets,
  type ExecutionContext,
  workspaceFile,
} from './capabilities.js';
import { isolatedCodexCommand, requireCodexDebugCredentials } from './codex-toolchain.js';
import type { ExecutionRow } from './execution-record.js';
import {
  candidateIsolationBackend,
  candidateIsolationCapability,
  candidateRunnerForDeployment,
  requireAgentIsolation,
} from './isolation.js';
import { decideRecovery } from './recovery.js';
import {
  groupAbsent,
  groupStopped,
  Supervisor,
  type SupervisorCommand,
  type SupervisorMarker,
  stopSupervisor,
  verifySupervisor,
  waitForGroupStopped,
} from './supervisor.js';
import {
  agentWorkPath,
  createWorkspace,
  requireDebugIsolation,
  type Workspace,
  workspacePath,
} from './workspace.js';

export type StartIntent = Extract<ActionIntent, { kind: 'start' }>;

function separatedAgentWorkspace(envelope: CompiledEnvelope): boolean {
  const id = envelope.plugin.id;
  const permissions = envelope.toolPermissions?.[id] as { isolation?: unknown } | undefined;
  return (id === 'codex' || id === 'agy') && permissions?.isolation === 'bubblewrap';
}

function agentWorkspaceFromRoot(root: string, envelope: CompiledEnvelope): Workspace {
  if (!separatedAgentWorkspace(envelope)) return { path: root, env: {} };
  const path = agentWorkPath(root);
  if (realpathSync(root) !== root || realpathSync(path) !== path) {
    throw new Error('Invalid isolated Agent workspace');
  }
  return { path, managedPath: root, env: {} };
}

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

/** Inspect the supervisor identity from an already-fenced persisted attempt. */
export async function stopFencedProcess(row: ExecutionRow): Promise<boolean> {
  if (!row.stop_fence) throw new Error('Stop requires a durable execution fence');
  const marker = markerOf(row);
  if (marker) return stopSupervisor(marker, 1000);
  return persistedGroupAbsent(row) || unreleased(row);
}

export interface ExternalOutcome {
  readonly result: PluginExecuteResult;
  readonly unknown?: boolean;
}

const unknownResult: ExternalOutcome = {
  result: { status: 'failed', error: 'external_effect_unknown' },
  unknown: true,
};

export interface ExternalExecutionStore {
  execution(runId: string, attemptId: string): ExecutionRow | undefined;
  launch(runId: string, attemptId: string, marker: SupervisorMarker): boolean;
  markExternalUnknown(runId: string, attemptId: string): void;
  workspace(runId: string, attemptId: string, path: string): boolean;
  isolate(runId: string, attemptId: string, note: string): void;
  resetUnreleased(runId: string, attemptId: string): void;
}

export class ExternalExecution {
  private readonly active = new Map<string, AbortController>();
  private readonly supervisors = new Map<string, Supervisor>();
  private readonly runningCommands = new Set<string>();
  constructor(
    private readonly store: ExternalExecutionStore,
    private readonly compiler: Compiler,
    private readonly blobs: BlobStore,
    private readonly assets: ExecutionAssets,
    private readonly graceMs: number,
    private readonly debugCredentials: AdapterDebugCredentials = {},
  ) {}

  private key(facts: ExecutionContext, intent: StartIntent): string {
    return JSON.stringify([facts.runId, intent.attemptId]);
  }

  private row(facts: ExecutionContext, intent: StartIntent): ExecutionRow {
    return this.store.execution(facts.runId, intent.attemptId)!;
  }

  private candidateEnvironment(
    workspace: Workspace,
    spec: ManagedProcessSpec,
    debug: boolean,
    envelope: CompiledEnvelope,
  ): Record<string, string> {
    if (!spec.candidateBuildRelative) {
      return {};
    }
    const build = workspaceFile(workspace.path, spec.candidateBuildRelative);
    mkdirSync(join(build, '.tmp'), { mode: 0o700, recursive: true });
    // An unavailable sandbox is infrastructure failure, never a candidate compile failure.
    const capability = candidateIsolationCapability(build, debug);
    if (!capability.available) {
      throw new Error(`candidate_isolation_unavailable: ${capability.reason}`);
    }
    const frozen = envelope.payload.frozenToolchainFacts as Record<string, string> | undefined;
    if (frozen?.candidateIsolation !== capability.backend) {
      throw new Error('Candidate isolation changed or was not frozen; recompile is required');
    }
    const unisolated = candidateIsolationBackend() === 'none';
    return {
      ADF_CANDIDATE_RUNNER: candidateRunnerForDeployment(),
      ADF_CANDIDATE_BUILD_DIR: build,
      // The passthrough entry refuses to run without this marker; the sandboxed
      // runner does not read it, so no sandbox can be switched off by environment.
      ...(unisolated ? { ADF_CANDIDATE_MODE: 'none' } : {}),
      ...(debug && !unisolated ? { ADF_CANDIDATE_STRICT_READ: '1' } : {}),
    };
  }

  private commandFor(
    facts: ExecutionContext,
    workspace: Workspace,
    spec: ManagedProcessSpec,
    envelope: CompiledEnvelope,
  ): SupervisorCommand {
    if (
      spec.stdin !== undefined &&
      (typeof spec.stdin !== 'string' || Buffer.byteLength(spec.stdin) > MAX_MANAGED_STDIN_BYTES)
    ) {
      throw new Error('Invalid managed process stdin');
    }
    if (
      spec.extraEnv &&
      Object.keys(spec.extraEnv).some(name => !['LANG', 'LC_ALL', 'TZ'].includes(name))
    ) {
      throw new Error('Environment variable not permitted');
    }
    const debug = facts.baseline.runMode === 'debug';
    const codex = envelope.plugin.id === 'codex';
    const agy = envelope.plugin.id === 'agy';
    if (debug && (codex || agy)) {
      const permissions = envelope.toolPermissions?.[envelope.plugin.id] as
        | { isolation?: unknown }
        | undefined;
      if (permissions?.isolation !== requireAgentIsolation()) {
        throw new Error('Agent isolation changed after confirmation; a new preview is required');
      }
    }
    const codexCredentials = this.debugCredentials.codex ?? {};
    const { CODEX_HOME, ...credentials } = codexCredentials;
    const codexHome = join(workspace.path, '.adf-codex-home');
    if (debug && codex) {
      requireCodexDebugCredentials(codexCredentials);
      mkdirSync(codexHome, { mode: 0o700 });
      if (CODEX_HOME) {
        const auth = join(codexHome, 'auth.json');
        copyFileSync(join(CODEX_HOME, 'auth.json'), auth);
        chmodSync(auth, 0o600);
      }
    }
    const executable = codex
      ? this.compiler.trustedCodexExecutables.resolve(spec.executable)
      : agy
        ? this.compiler.trustedAgyExecutables.resolve(spec.executable)
        : spec.executable;
    if (agy) {
      const probe = this.compiler.agyVersionProbe.probe(executable, debug);
      if (
        probe.agyVersion !== envelope.payload.agyVersion ||
        executable !== envelope.payload.executable
      ) {
        throw new Error('AGY toolchain changed after confirmation');
      }
      const frozenRoots = (envelope.toolPermissions?.agy as { readRoots?: unknown } | undefined)
        ?.readRoots;
      if (JSON.stringify(frozenRoots) !== JSON.stringify(this.compiler.agyReadRoots)) {
        throw new Error('AGY read roots changed after confirmation');
      }
    }
    const agyEnvironment = agy
      ? stageAgyHome(workspace.path, this.debugCredentials.agy ?? {}, debug)
      : {};
    const control = workspace.managedPath
      ? {
          managedRoot: workspace.managedPath,
          privateReadRoots: [
            this.blobs.dataDir,
            ...[
              ...(CODEX_HOME ? [join(CODEX_HOME, 'auth.json')] : []),
              ...(this.debugCredentials.agy?.AGY_HOME ? [this.debugCredentials.agy.AGY_HOME] : []),
            ]
              .filter(existsSync)
              .map(path => realpathSync(path)),
          ],
        }
      : undefined;
    const command =
      debug && agy
        ? isolatedAgyCommand(
            executable,
            spec.args,
            workspace.path,
            this.compiler.agyReadRoots,
            false,
            control,
          )
        : debug && codex
          ? isolatedCodexCommand(executable, spec.args, workspace.path, control)
          : { executable, args: spec.args };
    return {
      ...command,
      ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
      cwd: spec.cwdRelative ? workspaceFile(workspace.path, spec.cwdRelative) : workspace.path,
      env: {
        ...workspace.env,
        ...this.candidateEnvironment(workspace, spec, debug, envelope),
        ...spec.extraEnv,
        ...agyEnvironment,
        ...(debug && codex ? credentials : {}),
        ...(debug && codex ? { CODEX_HOME: codexHome } : {}),
      },
      graceMs: this.graceMs,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      ...(agy
        ? {
            stdoutPath: join(workspace.managedPath ?? workspace.path, AGY_RESULT),
            stdoutByteLimit: AGY_RESULT_LIMIT,
          }
        : {}),
      ...(!agy && spec.stdoutRelativePath
        ? { stdoutPath: workspaceFile(workspace.path, spec.stdoutRelativePath, true) }
        : {}),
      ...(spec.stderrRelativePath
        ? { stderrPath: workspaceFile(workspace.path, spec.stderrRelativePath, true) }
        : {}),
    };
  }

  private async openSession(
    facts: ExecutionContext,
    intent: StartIntent,
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<Supervisor> {
    const row = this.row(facts, intent);
    const supervisor = await Supervisor.prepare(
      workspace.managedPath ?? workspace.path,
      row.launch_token,
    );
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
    facts: ExecutionContext,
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
      const command = this.commandFor(facts, workspace, spec, intent.envelope);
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

  private async finishSession(facts: ExecutionContext, intent: StartIntent): Promise<void> {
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

  private clearAdapterCredentials(intent: StartIntent, row: ExecutionRow): void {
    if (!row.workspace_path) return;
    const path = separatedAgentWorkspace(intent.envelope)
      ? agentWorkPath(row.workspace_path)
      : row.workspace_path;
    if (intent.envelope.plugin.id === 'codex') {
      rmSync(join(path, '.adf-codex-home'), { recursive: true, force: true });
    } else if (intent.envelope.plugin.id === 'agy') {
      rmSync(join(path, AGY_HOME), { recursive: true, force: true });
    }
  }

  async execute(
    facts: ExecutionContext,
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
      const workspace = createWorkspace(
        this.blobs.dataDir,
        facts.runId,
        seq,
        separatedAgentWorkspace(intent.envelope),
      );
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
      this.clearAdapterCredentials(intent, row);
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
      this.clearAdapterCredentials(intent, row);
      return { result: { status: 'failed', error: String(error) }, unknown: !!marker };
    } finally {
      this.active.delete(key);
    }
  }

  async stop(facts: ExecutionContext, intent: StartIntent): Promise<boolean> {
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
      if (!(await waitForGroupStopped(marker))) {
        return false;
      }
      this.clearAdapterCredentials(intent, row);
      return true;
    }
    if (persistedGroupAbsent(row)) {
      this.store.markExternalUnknown(facts.runId, intent.attemptId);
      this.clearAdapterCredentials(intent, row);
      return true;
    }
    const stopped = unreleased(row);
    if (stopped) {
      this.clearAdapterCredentials(intent, row);
    }
    return stopped;
  }

  private resetBeforeLaunch(
    facts: ExecutionContext,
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
    facts: ExecutionContext,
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
        agentWorkspaceFromRoot(row.workspace_path, intent.envelope),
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
    facts: ExecutionContext,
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
    facts: ExecutionContext,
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
    if (row.stop_fence) {
      return undefined;
    }
    const stopped = wait ? await waitForGroupStopped(marker) : groupStopped(marker);
    // A cancellation may have fenced the attempt during the bounded teardown wait.
    row = this.row(facts, intent);
    if (row.stop_fence || !stopped) {
      return undefined;
    }
    this.clearAdapterCredentials(intent, row);
    return this.recoverStopped(facts, intent, row);
  }

  isLive(row: ExecutionRow): boolean {
    const marker = markerOf(row);
    return !!marker && verifySupervisor(marker);
  }
}
