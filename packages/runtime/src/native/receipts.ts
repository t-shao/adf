import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest } from '@adf/kernel';
import type { ExecutionRow } from '../execution/execution-record.js';
import type { ExternalExecutionStore } from '../execution/external.js';
import type { SupervisorMarker } from '../execution/supervisor.js';

export interface NativeReceiptBinding {
  readonly key: string;
  readonly inputDigest: string;
  readonly manifestDigest: string;
}
export type NativeTaskReceipt =
  | { readonly state: 'new' | 'pending' | 'unknown'; readonly id: string }
  | { readonly state: 'completed'; readonly id: string; readonly result: unknown };

type TaskRow = { binding: string; state: 'pending' | 'unknown' | 'completed'; result: string };
type DecisionRow = { binding: string; outcome: string };
export type NativeProcessRow = ExecutionRow & {
  readonly execution_seq: number;
  readonly envelope_digest: string;
  readonly runner_id: string;
  readonly runner_version: number;
  readonly external_unknown: number;
};

function digest(b: NativeReceiptBinding) {
  if (!b.key || !b.inputDigest || !b.manifestDigest)
    throw new Error('Incomplete native receipt binding');
  return computeCanonicalDigest({
    key: b.key,
    inputDigest: b.inputDigest,
    manifestDigest: b.manifestDigest,
  });
}

/** Only 'new' may submit. 'pending' and 'unknown' require reconciliation. */
export class NativeReceipts implements ExternalExecutionStore {
  #db: DatabaseSync;

  constructor(path: string, readOnly = false) {
    this.#db = new DatabaseSync(path, { readOnly });
    if (readOnly) return;
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS native_task_receipts (
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS native_decision_receipts (
        id TEXT NOT NULL, revision TEXT NOT NULL, binding TEXT NOT NULL,
        outcome TEXT NOT NULL, PRIMARY KEY(id,revision));
      CREATE TABLE IF NOT EXISTS native_process_receipts (
        execution_seq INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        start_intent_id TEXT NOT NULL, envelope_digest TEXT NOT NULL,
        runner_id TEXT NOT NULL DEFAULT 'shell-exec', runner_version INTEGER NOT NULL DEFAULT 1,
        execution_kind TEXT NOT NULL CHECK(execution_kind = 'process_group'),
        phase TEXT NOT NULL, stop_fence INTEGER NOT NULL DEFAULT 0,
        launch_token TEXT NOT NULL UNIQUE, workspace_path TEXT, supervisor_marker TEXT,
        pgid INTEGER, supervisor_pid INTEGER, staged_result_json TEXT,
        external_unknown INTEGER NOT NULL DEFAULT 0,
        UNIQUE(run_id,attempt_id));
      CREATE TABLE IF NOT EXISTS native_cancellations (
        run_id TEXT PRIMARY KEY, phase TEXT NOT NULL CHECK(phase IN ('cancel_requested','cancel_needs_recovery','cancelled')));
      CREATE TABLE IF NOT EXISTS native_artifact_index (
        pointer TEXT PRIMARY KEY, descriptor TEXT NOT NULL);`);
    this.#atomic(() => {
      const columns = this.#db.prepare('PRAGMA table_info(native_process_receipts)').all();
      // Earlier native receipts supported only shell-exec@1.
      if (!columns.some(column => column.name === 'runner_id')) {
        this.#db.exec(
          "ALTER TABLE native_process_receipts ADD COLUMN runner_id TEXT NOT NULL DEFAULT 'shell-exec'",
        );
      }
      if (!columns.some(column => column.name === 'runner_version')) {
        this.#db.exec(
          'ALTER TABLE native_process_receipts ADD COLUMN runner_version INTEGER NOT NULL DEFAULT 1',
        );
      }
    });
  }

  recordArtifact(pointer: string, descriptor: string): void {
    this.#atomic(() => {
      this.#db
        .prepare('INSERT OR IGNORE INTO native_artifact_index(pointer,descriptor) VALUES (?,?)')
        .run(pointer, descriptor);
      if (this.artifactDescriptor(pointer) !== descriptor) {
        throw new Error('Native artifact identity conflict');
      }
    });
  }

  artifactDescriptor(pointer: string): string | undefined {
    const row = this.#db
      .prepare('SELECT descriptor FROM native_artifact_index WHERE pointer=?')
      .get(pointer);
    return typeof row?.descriptor === 'string' ? row.descriptor : undefined;
  }

  close(): void {
    this.#db.close();
  }

  #atomic<T>(action: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #task(b: NativeReceiptBinding): TaskRow | undefined {
    const expected = digest(b);
    const row = this.#db
      .prepare('SELECT binding,state,result FROM native_task_receipts WHERE id=?')
      .get(b.key) as TaskRow | undefined;
    if (row && row.binding !== expected) throw new Error('Native task binding conflict');
    return row;
  }

  readTask(
    binding: NativeReceiptBinding,
  ): Exclude<NativeTaskReceipt, { state: 'new' }> | undefined {
    const row = this.#task(binding);
    if (!row) return undefined;
    return row.state === 'completed'
      ? { state: 'completed', id: binding.key, result: JSON.parse(row.result) }
      : { state: row.state, id: binding.key };
  }

  claimTask(b: NativeReceiptBinding): NativeTaskReceipt {
    return this.#atomic(() => {
      const id = b.key;
      const row = this.#task(b);
      if (!row) {
        this.#db
          .prepare("INSERT INTO native_task_receipts VALUES (?,?,'pending',NULL)")
          .run(id, digest(b));
        return { state: 'new', id };
      }
      return row.state === 'completed'
        ? { state: 'completed', id, result: JSON.parse(row.result) }
        : { state: row.state, id };
    });
  }

  /**
   * Claim and commit a supervisor reservation together. Existing claims never
   * grant permission to construct a new process, including before launch.
   */
  claimProcess(
    binding: NativeReceiptBinding,
    process: {
      runId: string;
      attemptId: string;
      intentId: string;
      envelopeDigest: string;
      runner: { id: string; version: number };
    },
  ): NativeTaskReceipt {
    return this.#atomic(() => {
      if (this.cancellation(process.runId)) throw new Error('Native run is fenced by cancellation');
      const existing = this.#task(binding);
      if (existing) {
        const row = this.execution(process.runId, process.attemptId);
        if (
          !row ||
          row.envelope_digest !== process.envelopeDigest ||
          row.start_intent_id !== process.intentId ||
          row.runner_id !== process.runner.id ||
          row.runner_version !== process.runner.version
        ) {
          throw new Error('Native process binding conflict');
        }
        return existing.state === 'completed'
          ? { state: 'completed', id: binding.key, result: JSON.parse(existing.result) }
          : { state: existing.state, id: binding.key };
      }
      this.#db
        .prepare("INSERT INTO native_task_receipts VALUES (?,?,'pending',NULL)")
        .run(binding.key, digest(binding));
      this.#db
        .prepare(`INSERT INTO native_process_receipts
        (run_id,attempt_id,start_intent_id,envelope_digest,runner_id,runner_version,execution_kind,phase,launch_token)
        VALUES (?,?,?,?,?,?,'process_group','preparing',?)`)
        .run(
          process.runId,
          process.attemptId,
          process.intentId,
          process.envelopeDigest,
          process.runner.id,
          process.runner.version,
          randomUUID(),
        );
      return { state: 'new', id: binding.key };
    });
  }

  execution(runId: string, attemptId: string): NativeProcessRow | undefined {
    return this.#db
      .prepare('SELECT * FROM native_process_receipts WHERE run_id=? AND attempt_id=?')
      .get(runId, attemptId) as unknown as NativeProcessRow | undefined;
  }

  cancellation(
    runId: string,
  ): 'cancel_requested' | 'cancel_needs_recovery' | 'cancelled' | undefined {
    // Read-only status may inspect a state directory created before cancellation existed.
    const table = this.#db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_cancellations'")
      .get();
    if (!table) return undefined;
    return this.#db.prepare('SELECT phase FROM native_cancellations WHERE run_id=?').get(runId)
      ?.phase as ReturnType<NativeReceipts['cancellation']>;
  }

  requestCancellation(runId: string): void {
    this.#atomic(() => {
      this.#db
        .prepare("INSERT OR IGNORE INTO native_cancellations VALUES (?,'cancel_requested')")
        .run(runId);
      this.#db
        .prepare(`UPDATE native_process_receipts SET stop_fence=1 WHERE run_id=?
        AND phase NOT IN ('succeeded','failed','stopped')`)
        .run(runId);
    });
  }

  cancellationAttempts(runId: string): NativeProcessRow[] {
    return this.#db
      .prepare(`SELECT * FROM native_process_receipts WHERE run_id=? AND stop_fence=1
      AND phase NOT IN ('succeeded','failed','stopped')`)
      .all(runId) as unknown as NativeProcessRow[];
  }

  finishCancellation(runId: string, stopped: boolean): void {
    this.#atomic(() => {
      if (!this.cancellation(runId)) throw new Error('Native cancellation has no fence');
      if (stopped) {
        this.#db
          .prepare(`UPDATE native_process_receipts SET phase='stopped' WHERE run_id=? AND stop_fence=1
          AND phase NOT IN ('succeeded','failed','stopped')`)
          .run(runId);
      }
      this.#db
        .prepare("UPDATE native_cancellations SET phase=? WHERE run_id=? AND phase<>'cancelled'")
        .run(stopped ? 'cancelled' : 'cancel_needs_recovery', runId);
    });
  }

  /** Read durable process evidence only; a completed process is not an evaluation verdict. */
  recentProcesses(runId: string) {
    const rows = this.#db
      .prepare(`SELECT phase, external_unknown FROM native_process_receipts
        WHERE run_id=? ORDER BY execution_seq DESC LIMIT 21`)
      .all(runId);
    return {
      truncated: rows.length > 20,
      entries: rows.slice(0, 20).map(row => {
        if (row.external_unknown || row.phase === 'needs_recovery') return 'needs_recovery';
        if (row.phase === 'succeeded') return 'completed';
        if (row.phase === 'failed' || row.phase === 'stopped') return row.phase;
        // A durable launch receipt does not prove the process is still running.
        return 'not_confirmed';
      }),
    };
  }

  workspace(runId: string, attemptId: string, path: string): boolean {
    return (
      this.#db
        .prepare(`UPDATE native_process_receipts SET workspace_path=?
      WHERE run_id=? AND attempt_id=? AND phase='preparing' AND stop_fence=0 AND workspace_path IS NULL`)
        .run(path, runId, attemptId).changes === 1
    );
  }

  launch(runId: string, attemptId: string, marker: SupervisorMarker): boolean {
    return (
      this.#db
        .prepare(`UPDATE native_process_receipts
      SET supervisor_pid=?,pgid=?,supervisor_marker=?,phase='launched'
      WHERE run_id=? AND attempt_id=? AND launch_token=? AND phase='preparing' AND stop_fence=0`)
        .run(marker.pid, marker.pgid, canonicalJson(marker), runId, attemptId, marker.launchToken)
        .changes === 1
    );
  }

  markExternalUnknown(runId: string, attemptId: string): void {
    this.#db
      .prepare(
        'UPDATE native_process_receipts SET external_unknown=1 WHERE run_id=? AND attempt_id=?',
      )
      .run(runId, attemptId);
  }

  resetUnreleased(runId: string, attemptId: string): void {
    // Native recovery in this slice does not redispatch even when the old
    // supervisor proved there was no user command before the crash.
    this.isolate(runId, attemptId, 'Native replay has no dispatch authority');
  }

  isolate(runId: string, attemptId: string, _note: string): void {
    this.#db
      .prepare(`UPDATE native_process_receipts SET phase='needs_recovery',external_unknown=1
      WHERE run_id=? AND attempt_id=? AND phase NOT IN ('succeeded','failed','stopped')`)
      .run(runId, attemptId);
  }

  private finishTaskRow(binding: NativeReceiptBinding, data: string): void {
    const row = this.#task(binding);
    if (!row) throw new Error('Native task not claimed');
    if (row.state === 'completed') {
      if (row.result !== data) throw new Error('Native task result conflict');
      return;
    }
    this.#db
      .prepare("UPDATE native_task_receipts SET state='completed',result=? WHERE id=?")
      .run(data, binding.key);
  }

  /** The adapter may complete only when it has authoritative evidence. */
  finishTask(binding: NativeReceiptBinding, result: unknown): void {
    const data = canonicalJson(result);
    this.#atomic(() => this.finishTaskRow(binding, data));
  }

  /** The supervisor has confirmed all writers stopped and the output was validated. */
  finishProcess(
    binding: NativeReceiptBinding,
    row: Pick<NativeProcessRow, 'run_id' | 'attempt_id' | 'launch_token'>,
    result: unknown,
  ): void {
    const data = canonicalJson(result);
    this.#atomic(() => {
      const affected = this.#db
        .prepare(`UPDATE native_process_receipts
        SET phase='succeeded', staged_result_json=?
        WHERE run_id=? AND attempt_id=? AND launch_token=? AND phase='launched'
          AND start_intent_id=? AND stop_fence=0 AND external_unknown=0`)
        .run(data, row.run_id, row.attempt_id, row.launch_token, binding.key);
      if (affected.changes !== 1) throw new Error('Native supervisor cannot commit this result');
      this.finishTaskRow(binding, data);
    });
  }

  markTaskUnknown(b: NativeReceiptBinding): void {
    this.#atomic(() => {
      if (!this.#task(b)) throw new Error('Native task not claimed');
      this.#db
        .prepare("UPDATE native_task_receipts SET state='unknown' WHERE id=? AND state='pending'")
        .run(b.key);
    });
  }

  #decision(b: NativeReceiptBinding, revision: string): DecisionRow | undefined {
    const expected = digest(b);
    if (!revision) throw new Error('Native decision revision is required');
    const row = this.#db
      .prepare('SELECT binding,outcome FROM native_decision_receipts WHERE id=? AND revision=?')
      .get(b.key, revision) as DecisionRow | undefined;
    if (row && row.binding !== expected) throw new Error('Native decision binding conflict');
    return row;
  }

  readDecision(b: NativeReceiptBinding, revision: string): string | undefined {
    return this.#decision(b, revision)?.outcome;
  }

  /** Caller admits only decisions for the currently pending revision. */
  recordDecision(b: NativeReceiptBinding, revision: string, outcome: string): void {
    if (!outcome) throw new Error('Native decision outcome is required');
    this.#atomic(() => {
      const row = this.#decision(b, revision);
      if (row) {
        if (row.outcome !== outcome) throw new Error('Native decision outcome conflict');
        return;
      }
      this.#db
        .prepare('INSERT INTO native_decision_receipts VALUES (?,?,?,?)')
        .run(b.key, revision, digest(b), outcome);
    });
  }
}
