import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest } from '@adf/kernel';
import type { ExecutionRow } from '../execution/execution-record.js';
import type { ExternalExecutionStore } from '../execution/external.js';
import type { SupervisorMarker } from '../execution/supervisor.js';
import type { TaskBinding, TaskState } from '../worker/worker-port.js';
import { GuidanceStore } from './guidance.js';
export type TaskReceipt =
  | { readonly state: 'new' | 'pending' | 'unknown'; readonly id: string }
  | { readonly state: 'completed'; readonly id: string; readonly result: unknown };

type TaskRow = { binding: string; state: 'pending' | 'unknown' | 'completed'; result: string };
type DecisionRow = { binding: string; outcome: string };
export type ProcessRecord = ExecutionRow & {
  readonly execution_seq: number;
  readonly envelope_digest: string;
  readonly runner_id: string;
  readonly runner_version: number;
  readonly external_unknown: number;
};

function digest(b: TaskBinding) {
  if (!b.key || !b.inputDigest || !b.manifestDigest) throw new Error('Incomplete receipt binding');
  return computeCanonicalDigest({
    key: b.key,
    inputDigest: b.inputDigest,
    manifestDigest: b.manifestDigest,
  });
}

function contextKey(runId: string, attemptId: string, binding: string) {
  return computeCanonicalDigest(['adf.attempt-context/v1', runId, attemptId, binding]);
}

export class TaskBindingConflict extends Error {
  constructor() {
    super('Task binding conflict');
  }
}

const applicationId = 0x41444652; // ADFR
const schemaVersion = 1;
const workerDeploymentKey = computeCanonicalDigest(['adf.worker-deployment/v1']);

/** Only 'new' may submit. 'pending' and 'unknown' require reconciliation. */
export class ReceiptStore implements ExternalExecutionStore {
  #db: DatabaseSync;

  // Check the SQLite header before SQLite can create WAL sidecars in a foreign directory.
  // The two identifiers are committed to the main file before WAL is enabled.
  static assertFormat(path: string): void {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(72);
      if (
        readSync(file, header, 0, header.length, 0) !== header.length ||
        header.readUInt32BE(68) !== applicationId ||
        header.readUInt32BE(60) !== schemaVersion
      )
        throw new Error('Unsupported receipt database. Use a new state directory.');
    } finally {
      closeSync(file);
    }
  }

  constructor(path: string, readOnly = false) {
    const existing = existsSync(path);
    if (existing) ReceiptStore.assertFormat(path);
    this.#db = new DatabaseSync(path, { readOnly });
    try {
      this.#db.exec('PRAGMA busy_timeout=5000');
      if (!existing) this.#atomic(() => this.createSchema());
      const format = this.#db.prepare('PRAGMA user_version').get();
      const identity = this.#db.prepare('PRAGMA application_id').get();
      if (format?.user_version !== schemaVersion || identity?.application_id !== applicationId)
        throw new Error('Unsupported receipt database. Use a new state directory.');
      if (!readOnly) this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  private createSchema() {
    this.#db.exec(`
      PRAGMA application_id=${applicationId};
      PRAGMA user_version=${schemaVersion};
      CREATE TABLE task_receipts (
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
      CREATE TABLE decision_receipts (
        id TEXT NOT NULL, revision TEXT NOT NULL, binding TEXT NOT NULL,
        outcome TEXT NOT NULL, PRIMARY KEY(id,revision));
      CREATE TABLE process_receipts (
        execution_seq INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        start_intent_id TEXT NOT NULL, envelope_digest TEXT NOT NULL,
        runner_id TEXT NOT NULL, runner_version INTEGER NOT NULL,
        execution_kind TEXT NOT NULL CHECK(execution_kind = 'process_group'),
        phase TEXT NOT NULL, stop_fence INTEGER NOT NULL DEFAULT 0,
        launch_token TEXT NOT NULL UNIQUE, workspace_path TEXT, supervisor_marker TEXT,
        pgid INTEGER, supervisor_pid INTEGER, staged_result_json TEXT,
        external_unknown INTEGER NOT NULL DEFAULT 0,
        UNIQUE(run_id,attempt_id));
      CREATE TABLE cancellations (
        run_id TEXT PRIMARY KEY, phase TEXT NOT NULL CHECK(phase IN ('cancel_requested','cancel_needs_recovery','cancelled')));
      CREATE TABLE artifact_index (
        pointer TEXT PRIMARY KEY, descriptor TEXT NOT NULL);`);
  }

  guidance(runId: string, roles: readonly string[], initialize = false) {
    return new GuidanceStore(this.#db, action => this.#atomic(action), runId, roles, initialize);
  }

  recordArtifact(pointer: string, descriptor: string): void {
    this.#atomic(() => this.#indexArtifact(pointer, descriptor));
  }

  #indexArtifact(pointer: string, descriptor: string) {
    this.#db
      .prepare('INSERT OR IGNORE INTO artifact_index(pointer,descriptor) VALUES (?,?)')
      .run(pointer, descriptor);
    if (this.artifactDescriptor(pointer) !== descriptor) {
      throw new Error('Artifact identity conflict');
    }
  }

  artifactDescriptor(pointer: string): string | undefined {
    const row = this.#db
      .prepare('SELECT descriptor FROM artifact_index WHERE pointer=?')
      .get(pointer);
    return typeof row?.descriptor === 'string' ? row.descriptor : undefined;
  }

  // An empty SDK store may be inspected before its first worker. Never attribute
  // existing tasks to a deployment that was not pinned when they were claimed.
  checkWorkerDeployment(deployment: string | undefined, initialize = false) {
    const check = () => {
      const pinned = this.artifactDescriptor(workerDeploymentKey);
      if (pinned === deployment) return;
      if (
        !deployment ||
        pinned !== undefined ||
        this.#db.prepare('SELECT 1 FROM task_receipts LIMIT 1').get()
      )
        throw new Error('Worker deployment receipt mismatch');
      if (initialize) this.#indexArtifact(workerDeploymentKey, deployment);
    };
    if (initialize && deployment) this.#atomic(check);
    else check();
  }

  workflowManifest(runId: string, initialDigest?: string) {
    const key = computeCanonicalDigest(['adf.memory-run/v1', runId]);
    if (initialDigest !== undefined) this.recordArtifact(key, initialDigest);
    return this.artifactDescriptor(key);
  }

  contextDescriptor(runId: string, attemptId: string, binding: string) {
    return this.artifactDescriptor(contextKey(runId, attemptId, binding));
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

  /** The ledger is append-only. Reading its order avoids races in wall-clock timestamps. */
  taskKeys(): string[] {
    return this.#db
      .prepare('SELECT id FROM task_receipts ORDER BY rowid')
      .all()
      .map(row => String(row.id));
  }

  completedResult(key: string): unknown {
    const row = this.#db
      .prepare("SELECT result FROM task_receipts WHERE id=? AND state='completed'")
      .get(key);
    if (typeof row?.result === 'string') return JSON.parse(row.result);
  }

  /** Count actual supervisor launches, including failed attempts, without the trace display limit. */
  launches(runId: string) {
    return this.#db
      .prepare(`SELECT runner_id AS id, runner_version AS version, COUNT(*) AS count
      FROM process_receipts WHERE run_id=? AND supervisor_marker IS NOT NULL
      GROUP BY runner_id, runner_version`)
      .all(runId) as { id: string; version: number; count: number }[];
  }

  #task(b: TaskBinding): TaskRow | undefined {
    const expected = digest(b);
    const row = this.#db
      .prepare('SELECT binding,state,result FROM task_receipts WHERE id=?')
      .get(b.key) as TaskRow | undefined;
    if (row && row.binding !== expected) throw new TaskBindingConflict();
    return row;
  }

  readTask(binding: TaskBinding): Exclude<TaskReceipt, { state: 'new' }> | undefined {
    const row = this.#task(binding);
    if (!row) return undefined;
    return row.state === 'completed'
      ? { state: 'completed', id: binding.key, result: JSON.parse(row.result) }
      : { state: row.state, id: binding.key };
  }

  claimTask(b: TaskBinding): TaskReceipt {
    return this.#atomic(() => {
      const id = b.key;
      const row = this.#task(b);
      if (!row) {
        this.#db
          .prepare("INSERT INTO task_receipts VALUES (?,?,'pending',NULL)")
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
    binding: TaskBinding,
    process: {
      runId: string;
      attemptId: string;
      intentId: string;
      contextDigest?: string;
      envelopeDigest: string;
      runner: { id: string; version: number };
    },
    mode: 'submit' | 'reconcile' = 'submit',
  ): TaskReceipt {
    return this.#atomic(() => {
      if (this.cancellation(process.runId)) throw new Error('Run is fenced by cancellation');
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
          throw new Error('Process binding conflict');
        }
        return existing.state === 'completed'
          ? { state: 'completed', id: binding.key, result: JSON.parse(existing.result) }
          : { state: existing.state, id: binding.key };
      }
      if (mode === 'reconcile') throw new Error('Cannot recover an absent task');
      this.#db
        .prepare("INSERT INTO task_receipts VALUES (?,?,'pending',NULL)")
        .run(binding.key, digest(binding));
      this.#db
        .prepare(`INSERT INTO process_receipts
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
      if (process.contextDigest)
        this.#indexArtifact(
          contextKey(process.runId, process.attemptId, digest(binding)),
          process.contextDigest,
        );
      return { state: 'new', id: binding.key };
    });
  }

  // One snapshot prevents observing a task commit without its process evidence.
  processEvidence(runId: string, attemptId: string) {
    return this.#db
      .prepare(`SELECT p.*, t.binding, t.state AS task_state, t.result AS task_result
       FROM process_receipts p LEFT JOIN task_receipts t ON t.id=p.start_intent_id
       WHERE p.run_id=? AND p.attempt_id=?`)
      .get(runId, attemptId) as unknown as
      | (ProcessRecord & {
          binding: string | null;
          task_state: TaskRow['state'] | null;
          task_result: string | null;
        })
      | undefined;
  }

  execution(runId: string, attemptId: string): ProcessRecord | undefined {
    return this.#db
      .prepare('SELECT * FROM process_receipts WHERE run_id=? AND attempt_id=?')
      .get(runId, attemptId) as unknown as ProcessRecord | undefined;
  }

  cancellation(
    runId: string,
  ): 'cancel_requested' | 'cancel_needs_recovery' | 'cancelled' | undefined {
    return this.#db.prepare('SELECT phase FROM cancellations WHERE run_id=?').get(runId)
      ?.phase as ReturnType<ReceiptStore['cancellation']>;
  }

  requestCancellation(runId: string): void {
    this.#atomic(() => {
      this.#db
        .prepare("INSERT OR IGNORE INTO cancellations VALUES (?,'cancel_requested')")
        .run(runId);
      this.#db
        .prepare(`UPDATE process_receipts SET stop_fence=1 WHERE run_id=?
        AND phase NOT IN ('succeeded','failed','stopped')`)
        .run(runId);
    });
  }

  cancellationAttempts(runId: string): ProcessRecord[] {
    return this.#db
      .prepare(`SELECT * FROM process_receipts WHERE run_id=? AND stop_fence=1
      AND phase NOT IN ('succeeded','failed','stopped')`)
      .all(runId) as unknown as ProcessRecord[];
  }

  finishCancellation(runId: string, stopped: boolean): void {
    this.#atomic(() => {
      if (!this.cancellation(runId)) throw new Error('Cancellation has no fence');
      if (stopped) {
        this.#db
          .prepare(`UPDATE process_receipts SET phase='stopped' WHERE run_id=? AND stop_fence=1
          AND phase NOT IN ('succeeded','failed','stopped')`)
          .run(runId);
      }
      this.#db
        .prepare("UPDATE cancellations SET phase=? WHERE run_id=? AND phase<>'cancelled'")
        .run(stopped ? 'cancelled' : 'cancel_needs_recovery', runId);
    });
  }

  /** A bounded index read. Never expose workspaces, launch tokens or staged output. */
  attempts(runId: string, after: number, limit: number) {
    const rows = this.#db
      .prepare(`SELECT p.execution_seq, p.attempt_id, p.envelope_digest, p.runner_id,
        p.runner_version, p.phase, p.external_unknown, t.state AS task_state
        FROM process_receipts p LEFT JOIN task_receipts t ON t.id=p.start_intent_id
        WHERE p.run_id=? AND p.execution_seq>? ORDER BY p.execution_seq LIMIT ?`)
      .all(runId, after, limit) as unknown as (Pick<
      ProcessRecord,
      | 'execution_seq'
      | 'attempt_id'
      | 'envelope_digest'
      | 'runner_id'
      | 'runner_version'
      | 'phase'
      | 'external_unknown'
    > & { task_state: TaskRow['state'] | null })[];
    return rows.map(row => ({
      sequence: row.execution_seq,
      attemptId: row.attempt_id,
      envelopeDigest: row.envelope_digest,
      runner: { id: row.runner_id, version: row.runner_version },
      state: processState(row.phase, row.external_unknown, row.task_state),
    }));
  }

  /** Read durable process evidence only; a completed process is not an evaluation verdict. */
  recentProcesses(runId: string) {
    const rows = this.#db
      .prepare(`SELECT p.phase, p.external_unknown,t.state AS task_state FROM process_receipts p
        LEFT JOIN task_receipts t ON t.id=p.start_intent_id
        WHERE p.run_id=? ORDER BY execution_seq DESC LIMIT 21`)
      .all(runId);
    return {
      truncated: rows.length > 20,
      entries: rows
        .slice(0, 20)
        .map(row => processState(row.phase, row.external_unknown, row.task_state)),
    };
  }

  workspace(runId: string, attemptId: string, path: string): boolean {
    return (
      this.#db
        .prepare(`UPDATE process_receipts SET workspace_path=?
      WHERE run_id=? AND attempt_id=? AND phase='preparing' AND stop_fence=0 AND workspace_path IS NULL`)
        .run(path, runId, attemptId).changes === 1
    );
  }

  launch(runId: string, attemptId: string, marker: SupervisorMarker): boolean {
    return (
      this.#db
        .prepare(`UPDATE process_receipts
      SET supervisor_pid=?,pgid=?,supervisor_marker=?,phase='launched'
      WHERE run_id=? AND attempt_id=? AND launch_token=? AND phase='preparing' AND stop_fence=0`)
        .run(marker.pid, marker.pgid, canonicalJson(marker), runId, attemptId, marker.launchToken)
        .changes === 1
    );
  }

  markExternalUnknown(runId: string, attemptId: string): void {
    this.#db
      .prepare('UPDATE process_receipts SET external_unknown=1 WHERE run_id=? AND attempt_id=?')
      .run(runId, attemptId);
  }

  resetUnreleased(runId: string, attemptId: string): void {
    // Recovery never redispatches, even when the previous
    // supervisor proved there was no user command before the crash.
    this.isolate(runId, attemptId, 'Replay has no dispatch authority');
  }

  isolate(runId: string, attemptId: string, _note: string): void {
    this.#db
      .prepare(`UPDATE process_receipts SET phase='needs_recovery',external_unknown=1
      WHERE run_id=? AND attempt_id=? AND phase NOT IN ('succeeded','failed','stopped')`)
      .run(runId, attemptId);
  }

  private finishTaskRow(binding: TaskBinding, data: string): void {
    const row = this.#task(binding);
    if (!row) throw new Error('Task not claimed');
    if (row.state === 'completed') {
      if (row.result !== data) throw new Error('Task result conflict');
      return;
    }
    this.#db
      .prepare("UPDATE task_receipts SET state='completed',result=? WHERE id=?")
      .run(data, binding.key);
  }

  /** The adapter may complete only when it has authoritative evidence. */
  finishTask(binding: TaskBinding, result: unknown): void {
    const data = canonicalJson(result);
    this.#atomic(() => this.finishTaskRow(binding, data));
  }

  /** The supervisor has confirmed all writers stopped and the output was validated. */
  finishProcess(
    binding: TaskBinding,
    row: Pick<ProcessRecord, 'run_id' | 'attempt_id' | 'launch_token'>,
    result: { readonly status: 'succeeded' | 'failed' },
    artifacts: readonly { pointer: string; descriptor: string }[] = [],
  ): void {
    const data = canonicalJson(result);
    this.#atomic(() => {
      const affected = this.#db
        .prepare(`UPDATE process_receipts
        SET phase=?, staged_result_json=?
        WHERE run_id=? AND attempt_id=? AND launch_token=? AND phase='launched'
          AND start_intent_id=? AND stop_fence=0 AND external_unknown=0`)
        .run(result.status, data, row.run_id, row.attempt_id, row.launch_token, binding.key);
      if (affected.changes !== 1) throw new Error('Supervisor cannot commit this result');
      for (const { pointer, descriptor } of artifacts) this.#indexArtifact(pointer, descriptor);
      this.finishTaskRow(binding, data);
    });
  }

  markTaskUnknown(b: TaskBinding): void {
    this.#atomic(() => {
      if (!this.#task(b)) throw new Error('Task not claimed');
      this.#db
        .prepare("UPDATE task_receipts SET state='unknown' WHERE id=? AND state='pending'")
        .run(b.key);
    });
  }

  #decision(b: TaskBinding, revision: string): DecisionRow | undefined {
    const expected = digest(b);
    if (!revision) throw new Error('Decision revision is required');
    const row = this.#db
      .prepare('SELECT binding,outcome FROM decision_receipts WHERE id=? AND revision=?')
      .get(b.key, revision) as DecisionRow | undefined;
    if (row && row.binding !== expected) throw new Error('Decision binding conflict');
    return row;
  }

  readDecision(b: TaskBinding, revision: string): string | undefined {
    return this.#decision(b, revision)?.outcome;
  }

  /** Caller admits only decisions for the currently pending revision. */
  recordDecision(b: TaskBinding, revision: string, outcome: string): void {
    if (!outcome) throw new Error('Decision outcome is required');
    this.#atomic(() => {
      const row = this.#decision(b, revision);
      if (row) {
        if (row.outcome !== outcome) throw new Error('Decision outcome conflict');
        return;
      }
      this.#db
        .prepare('INSERT INTO decision_receipts VALUES (?,?,?,?)')
        .run(b.key, revision, digest(b), outcome);
    });
  }
}

export function processState(phase: unknown, externalUnknown: unknown, state: unknown): TaskState {
  if (phase === 'stopped' || phase === 'failed') return phase;
  if (externalUnknown || phase === 'needs_recovery' || state === 'unknown' || !state)
    return 'needs_recovery';
  if (phase === 'succeeded' && state === 'completed') return 'completed';
  // A persisted launch does not prove a writer is still running.
  return 'not_confirmed';
}
