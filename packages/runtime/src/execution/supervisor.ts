import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ManagedProcessResult } from '@adf/plugin-sdk';
import { FileLock } from '../storage/owner-lock.js';

export interface SupervisorMarker {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly lockPath: string;
  readonly launchToken: string;
}

interface ProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly ppid: number;
  readonly status: string;
}

function groupRows(): ProcessRow[] {
  const output = execFileSync('/bin/ps', ['-eo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8' });
  return output
    .trim()
    .split('\n')
    .map(line => {
      const [pid, ppid, pgid, status] = line.trim().split(/\s+/);
      return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), status: status ?? '' };
    });
}

function startTime(pid: number): string | undefined {
  try {
    return (
      execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

function lockHeld(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  const probe = FileLock.tryAcquire(path, false);
  if (!probe) {
    return true;
  }
  probe.release();
  return false;
}

// Call only while holding the sentinel; an unreleased proof is not terminal
// until the supervisor has relinquished the lock.
function terminalProofMatches(lockPath: string, launchToken: string): boolean {
  const proof = JSON.parse(
    readFileSync(join(dirname(lockPath), '.adf-supervisor-proof.json'), 'utf8'),
  ) as { launchToken: string; state: string };
  return proof.launchToken === launchToken && ['stopped', 'unreleased'].includes(proof.state);
}

function hasTerminalProof(marker: SupervisorMarker): boolean {
  if (
    marker.startTime === 'unverifiable' ||
    marker.pid !== marker.pgid ||
    !Number.isSafeInteger(marker.pgid) ||
    marker.pgid <= 1
  ) {
    return false;
  }
  try {
    const lock = FileLock.tryAcquire(marker.lockPath, false);
    if (!lock) return false;
    try {
      return terminalProofMatches(marker.lockPath, marker.launchToken);
    } finally {
      lock.release();
    }
  } catch {
    return false;
  }
}

export function verifySupervisor(marker: SupervisorMarker): boolean {
  try {
    if (
      marker.pid !== marker.pgid ||
      !Number.isSafeInteger(marker.pid) ||
      marker.pid <= 1 ||
      !lockHeld(marker.lockPath)
    ) {
      return false;
    }
    const identity = JSON.parse(readFileSync(marker.lockPath, 'utf8')) as {
      pid: number;
      launchToken: string;
    };
    return (
      identity.pid === marker.pid &&
      identity.launchToken === marker.launchToken &&
      startTime(marker.pid) === marker.startTime &&
      groupRows().some(
        row => row.pid === marker.pid && row.pgid === marker.pgid && !row.status.startsWith('Z'),
      )
    );
  } catch {
    return false;
  }
}

export function groupAbsent(pgid: number, lockPath: string, launchToken: string): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return false;
  }
  try {
    const lock = FileLock.tryAcquire(lockPath, false);
    if (!lock) {
      return false;
    }
    try {
      // Read the durable proof after acquiring the sentinel. A pre-GO proof
      // sampled before the worker releases its lock is not terminal evidence.
      if (!terminalProofMatches(lockPath, launchToken)) {
        return false;
      }
      const rows = groupRows();
      const roots = new Set([pgid]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const row of rows) {
          if ((roots.has(row.ppid) || row.pgid === pgid) && !roots.has(row.pid)) {
            roots.add(row.pid);
            changed = true;
          }
        }
      }
      return !rows.some(row => roots.has(row.pid) && !row.status.startsWith('Z'));
    } finally {
      lock.release();
    }
  } catch {
    return false;
  }
}

export function groupStopped(marker: SupervisorMarker): boolean {
  return groupAbsent(marker.pgid, marker.lockPath, marker.launchToken);
}

export async function waitForGroupStopped(marker: SupervisorMarker): Promise<boolean> {
  if (groupStopped(marker)) return true;
  if (!hasTerminalProof(marker)) return false;

  // The worker writes terminal proof and releases the sentinel before its
  // process exits. Allow briefly for that teardown, never for unproved writers.
  const deadline = performance.now() + 1000;
  while (performance.now() < deadline) {
    await setTimeout(25);
    if (groupStopped(marker)) return true;
    if (!hasTerminalProof(marker)) return false;
  }
  return false;
}

/** Maximum complete CLI event stream per authorized attempt. */
export const trajectoryLimit = 16 * 1024 * 1024;

export interface SupervisorCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Host-only authentication. Discard all IO and never seal it as a task result. */
  readonly authorizationOnly?: true;
  /** The CLI stream binds the native transcript and supplies the terminal result only. */
  readonly transcript?: 'antigravity-cli';
  readonly stdoutPath?: string;
  readonly stdoutByteLimit?: number;
  /** Bound and return an optional observation in memory, without a durable raw log. */
  readonly transientStdout?: true;
  /** Observer only. A terminal JSON result may have its own independent bound. */
  readonly trajectory?: { readonly limit: number; readonly promptDigest?: string };
  readonly stderrPath?: string;
  readonly discardStdout?: true;
  readonly discardStderr?: true;
  readonly timeoutMs?: number;
  readonly graceMs?: number;
}

export class Supervisor {
  private readonly lines: AsyncIterator<string>;
  readonly exited: Promise<void>;
  private running = false;

  private constructor(
    readonly marker: SupervisorMarker,
    readonly child: ChildProcess,
    lines: AsyncIterator<string>,
    exited: Promise<void>,
  ) {
    this.lines = lines;
    this.exited = exited;
  }

  static async prepare(workspace: string, launchToken: string): Promise<Supervisor> {
    const worker = fileURLToPath(new URL('./supervisor-worker.mjs', import.meta.url));
    const child = spawn(process.execPath, [worker, workspace, launchToken], {
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    child.stdin?.on('error', () => {});
    const exited = new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    try {
      const handshake = await Promise.race([
        lines.next(),
        exited.then(() => ({ done: true, value: undefined })),
      ]);
      if (handshake.done || handshake.value !== 'ready' || !child.pid) {
        throw new Error('Invalid supervisor handshake');
      }
      const started = startTime(child.pid);
      if (!started) {
        throw new Error('Cannot identify supervisor');
      }
      const marker = {
        pid: child.pid,
        pgid: child.pid,
        startTime: started,
        lockPath: join(workspace, '.adf-supervisor.lock'),
        launchToken,
      };
      if (!verifySupervisor(marker)) {
        throw new Error('Supervisor identity not verified');
      }
      return new Supervisor(marker, child, lines, exited);
    } catch (error) {
      child.stdin?.end();
      throw error;
    }
  }

  releaseGo(): void {
    this.child.stdin!.write(Buffer.from([71]));
  }

  async run(command: SupervisorCommand): Promise<ManagedProcessResult> {
    if (this.running) {
      throw new Error('Supervisor requires sequential commands');
    }
    this.running = true;
    try {
      this.child.stdin!.write(`${JSON.stringify(command)}\n`);
      const response = await this.lines.next();
      if (response.done) {
        throw new Error('Supervisor exited before command result');
      }
      return JSON.parse(response.value) as ManagedProcessResult;
    } finally {
      this.running = false;
    }
  }

  async finish(): Promise<void> {
    if (this.running) {
      throw new Error('Cannot finish an active command');
    }
    this.child.stdin!.write('FINISH\n');
    await this.exited;
    this.child.stdin!.end();
  }

  abandon(): void {
    this.child.stdin!.end();
  }
}

export async function stopSupervisor(marker: SupervisorMarker, graceMs = 5000): Promise<boolean> {
  if (groupStopped(marker)) {
    return true;
  }
  if (!verifySupervisor(marker)) {
    return waitForGroupStopped(marker);
  }
  // Ask the verified supervisor to drain its tracked tree. It retains the sentinel
  // through TERM and KILL of its writers; killing the supervisor would lose proof.
  try {
    process.kill(marker.pid, 'SIGTERM');
  } catch {
    return waitForGroupStopped(marker);
  }
  const deadline = performance.now() + graceMs + 5000;
  while (performance.now() < deadline) {
    if (groupStopped(marker)) {
      return true;
    }
    if (!verifySupervisor(marker)) {
      return waitForGroupStopped(marker);
    }
    await setTimeout(25);
  }
  return waitForGroupStopped(marker);
}
