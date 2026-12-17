import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ActionIntent, applyEvents, canonicalJson, type KernelEvent } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import type { SupervisorMarker } from '../execution/supervisor.js';
import {
  bridgeParentFor,
  type CohortEffect,
  type CohortFact,
  type ParallelManifest,
  parallelPlan,
  validateParallelManifest,
} from '../parallel-cohort.js';
import type { RunSnapshot } from '../preview.js';
import type { OwnerLock } from './owner-lock.js';
import { schema } from './schema.js';

export interface Receipt {
  readonly scope: readonly string[];
  readonly key: string;
  readonly method: string;
  readonly digest: string;
  readonly kind: 'result' | 'business_error';
  readonly response: unknown;
}

export interface Pin {
  readonly ownerKind: string;
  readonly ownerId: string;
  readonly objectKind: 'blob' | 'git_ref';
  readonly objectRef: string;
}

export interface ExecutionRow {
  readonly run_id: string;
  readonly attempt_id: string;
  readonly execution_kind: 'in_process' | 'process_group';
  readonly phase: string;
  readonly stop_fence: number;
  readonly launch_token: string;
  readonly workspace_path: string | null;
  readonly supervisor_marker: string | null;
  readonly pgid: number | null;
  readonly supervisor_pid: number | null;
  readonly staged_result_json: string | null;
  readonly start_intent_id: string;
}

export interface CommitOptions {
  readonly before: RunSnapshot | null;
  readonly after: RunSnapshot;
  readonly intents: readonly ActionIntent[];
  readonly pins?: readonly Pin[];
  readonly receipt?: Receipt;
  readonly completed?: ActionIntent;
  readonly experimentSpecDigest?: string;
}

export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(private readonly owner: OwnerLock) {
    owner.attachWriter();
    try {
      this.db = new DatabaseSync(join(owner.dataDir, 'adf.sqlite'));
    } catch (error) {
      owner.detachWriter();
      throw error;
    }
    try {
      this.db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
      );
      this.db.exec(schema);
    } catch (error) {
      this.db.close();
      owner.detachWriter();
      throw error;
    }
  }

  close(): void {
    this.db.close();
    this.owner.detachWriter();
  }

  private atomic<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  loadRuns(): Map<string, RunSnapshot> {
    const snapshots = new Map<string, RunSnapshot>();
    for (const row of this.db.prepare('SELECT run_id, head_event_seq FROM runs').all()) {
      const runId = String(row.run_id);
      const events = this.db
        .prepare('SELECT payload_json FROM events WHERE run_id = ? ORDER BY event_seq')
        .all(runId)
        .map(event => JSON.parse(String(event.payload_json)) as KernelEvent);
      const facts = applyEvents(null, events);
      if (facts.eventSeq !== row.head_event_seq) {
        throw new Error(`Run head mismatch: ${runId}`);
      }
      snapshots.set(runId, { events, facts });
    }
    return snapshots;
  }

  private guardParallelRun(manifest: ParallelManifest, expectedHead: number): void {
    const run = this.db
      .prepare('SELECT status, head_event_seq, bundle_digest FROM runs WHERE run_id = ?')
      .get(manifest.runId);
    const first = this.db
      .prepare('SELECT kind FROM events WHERE run_id = ? ORDER BY event_seq LIMIT 1')
      .get(manifest.runId);
    if (
      run?.status !== 'running' ||
      run.head_event_seq !== expectedHead ||
      run.bundle_digest !== manifest.workflowDigest ||
      (first?.kind !== 'RunInitializedLangGraphV1' &&
        first?.kind !== 'RunInitializedLangGraphBridgeV1')
    ) {
      throw new Error('Stale or unfenced parallel run');
    }
  }

  private parallelRows(runId: string, groupId: string) {
    return this.db
      .prepare(
        'SELECT request_key, fact_json FROM parallel_facts WHERE run_id = ? AND group_id = ? ORDER BY ordinal',
      )
      .all(runId, groupId);
  }

  private persistParallelEffects(
    manifest: ParallelManifest,
    effects: readonly CohortEffect[],
  ): void {
    const statement = this.db.prepare(
      'INSERT INTO parallel_effects VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    );
    for (const effect of effects) {
      statement.run(manifest.runId, manifest.groupId, effect.id, canonicalJson(effect));
    }
  }

  /** Internal migration checkpoint: no Driver/RPC path activates or dispatches this cohort. */
  async openParallelCohort(input: ParallelManifest, expectedHead: number): Promise<void> {
    const manifest = JSON.parse(canonicalJson(input)) as ParallelManifest;
    validateParallelManifest(manifest);
    const effects = await parallelPlan(manifest, []);
    this.atomic(() => {
      this.guardParallelRun(manifest, expectedHead);
      const encoded = canonicalJson(manifest);
      const current = this.db
        .prepare('SELECT manifest_json FROM parallel_cohorts WHERE run_id = ? AND group_id = ?')
        .get(manifest.runId, manifest.groupId);
      if (current) {
        if (current.manifest_json !== encoded) throw new Error('Parallel manifest is frozen');
        return;
      }
      this.db
        .prepare('INSERT INTO parallel_cohorts VALUES (?, ?, ?)')
        .run(manifest.runId, manifest.groupId, encoded);
      this.persistParallelEffects(manifest, effects);
    });
  }

  async appendParallelFact(
    runId: string,
    groupId: string,
    expectedHead: number,
    expectedOrdinal: number,
    key: string,
    input: CohortFact,
  ): Promise<void> {
    if (!key || key.length > 128) throw new Error('Invalid parallel receipt key');
    const row = this.db
      .prepare('SELECT manifest_json FROM parallel_cohorts WHERE run_id = ? AND group_id = ?')
      .get(runId, groupId);
    if (!row) throw new Error('Missing parallel cohort');
    const manifest = JSON.parse(String(row.manifest_json)) as ParallelManifest;
    const encoded = canonicalJson(input);
    const before = this.parallelRows(runId, groupId);
    const previous = before.find(record => record.request_key === key);
    if (previous) {
      if (previous.fact_json !== encoded) throw new Error('Conflicting parallel receipt key');
      return;
    }
    if (before.length !== expectedOrdinal) throw new Error('Stale parallel cohort ordinal');
    const effects = await parallelPlan(manifest, [
      ...before.map(record => JSON.parse(String(record.fact_json)) as CohortFact),
      JSON.parse(encoded) as CohortFact,
    ]);
    this.atomic(() => {
      this.guardParallelRun(manifest, expectedHead);
      const after = this.parallelRows(runId, groupId);
      const receipt = after.find(record => record.request_key === key);
      if (receipt) {
        if (receipt.fact_json !== encoded) throw new Error('Conflicting parallel receipt key');
        return;
      }
      if (after.length !== expectedOrdinal) throw new Error('Stale parallel cohort ordinal');
      this.db
        .prepare('INSERT INTO parallel_facts VALUES (?, ?, ?, ?, ?)')
        .run(runId, groupId, expectedOrdinal, key, encoded);
      this.persistParallelEffects(manifest, effects);
    });
  }

  async parallelFrontier(runId: string, groupId: string) {
    const row = this.db
      .prepare('SELECT manifest_json FROM parallel_cohorts WHERE run_id = ? AND group_id = ?')
      .get(runId, groupId);
    if (!row) throw new Error('Missing parallel cohort');
    const manifest = JSON.parse(String(row.manifest_json)) as ParallelManifest;
    const facts = this.parallelRows(runId, groupId).map(
      row => JSON.parse(String(row.fact_json)) as CohortFact,
    );
    return {
      ordinal: facts.length,
      cancelled: facts.at(-1)?.kind === 'cancel',
      effects: await parallelPlan(manifest, facts),
    };
  }

  /** Historical planned effects, never a claimable queue. */
  parallelEvidence(runId: string, groupId: string) {
    const effects = this.db
      .prepare(
        'SELECT payload_json FROM parallel_effects WHERE run_id = ? AND group_id = ? ORDER BY rowid',
      )
      .all(runId, groupId);
    return {
      factCount: this.parallelRows(runId, groupId).length,
      effects: effects.map(row => JSON.parse(String(row.payload_json)) as CohortEffect),
    };
  }

  receipt(scope: readonly string[], key: string): Receipt | undefined {
    const row = this.db
      .prepare('SELECT * FROM receipts WHERE scope = ? AND idempotency_key = ?')
      .get(canonicalJson(scope), key);
    return row
      ? {
          scope,
          key,
          method: String(row.method),
          digest: String(row.request_digest),
          kind: row.outcome_kind as Receipt['kind'],
          response: JSON.parse(String(row.response_json)),
        }
      : undefined;
  }

  private insertReceipt(receipt: Receipt, timestamp: string): void {
    this.db
      .prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        canonicalJson(receipt.scope),
        receipt.key,
        receipt.method,
        receipt.digest,
        receipt.kind,
        canonicalJson(receipt.response),
        timestamp,
      );
  }

  recordReceipt(receipt: Receipt): void {
    this.atomic(() => this.insertReceipt(receipt, new Date().toISOString()));
  }

  replaceResult(receipt: Receipt): void {
    this.atomic(() => {
      const changed = this.db
        .prepare(
          "UPDATE receipts SET response_json = ? WHERE scope = ? AND idempotency_key = ? AND request_digest = ? AND outcome_kind = 'result'",
        )
        .run(
          canonicalJson(receipt.response),
          canonicalJson(receipt.scope),
          receipt.key,
          receipt.digest,
        );
      if (changed.changes !== 1) {
        throw new Error('Missing command receipt');
      }
    });
  }

  pendingIntents(): { runId: string; intent: ActionIntent }[] {
    return this.db
      .prepare(
        "SELECT run_id, payload_json FROM outbox WHERE state IN ('pending', 'dispatched') ORDER BY created_event_seq, rowid",
      )
      .all()
      .map(row => ({
        runId: String(row.run_id),
        intent: JSON.parse(String(row.payload_json)) as ActionIntent,
      }));
  }

  execution(runId: string, attemptId: string): ExecutionRow | undefined {
    return this.db
      .prepare('SELECT * FROM executions WHERE run_id = ? AND attempt_id = ?')
      .get(runId, attemptId) as unknown as ExecutionRow | undefined;
  }

  executionSummary(runId: string): unknown[] {
    return this.db
      .prepare(
        'SELECT attempt_id AS attemptId, execution_kind AS executionKind, phase, stop_fence AS stopFence, envelope_digest AS envelopeDigest, external_effect_state AS externalEffectState, recovery_note AS recoveryNote FROM executions WHERE run_id = ?',
      )
      .all(runId);
  }

  intent(runId: string, attemptId: string, kind: 'start' | 'stop'): ActionIntent | undefined {
    const row = this.db
      .prepare(
        'SELECT payload_json FROM outbox WHERE run_id = ? AND attempt_id = ? AND kind = ? ORDER BY created_event_seq DESC LIMIT 1',
      )
      .get(runId, attemptId, kind);
    return row ? (JSON.parse(String(row.payload_json)) as ActionIntent) : undefined;
  }

  workspace(runId: string, attemptId: string, path: string): boolean {
    return this.atomic(
      () =>
        this.db
          .prepare(
            "UPDATE executions SET workspace_path = ? WHERE run_id = ? AND attempt_id = ? AND phase = 'preparing' AND stop_fence = 0",
          )
          .run(path, runId, attemptId).changes === 1,
    );
  }

  launch(runId: string, attemptId: string, marker: SupervisorMarker): boolean {
    return this.atomic(
      () =>
        this.db
          .prepare(
            "UPDATE executions SET supervisor_pid = ?, pgid = ?, pid = ?, supervisor_marker = ?, phase = 'launched', updated_at = ? WHERE run_id = ? AND attempt_id = ? AND phase = 'preparing' AND stop_fence = 0",
          )
          .run(
            marker.pid,
            marker.pgid,
            marker.pid,
            canonicalJson(marker),
            new Date().toISOString(),
            runId,
            attemptId,
          ).changes === 1,
    );
  }

  stageResult(runId: string, attemptId: string, result: unknown, unknown = false): boolean {
    return this.atomic(
      () =>
        this.db
          .prepare(
            "UPDATE executions SET phase = 'result_staged', staged_result_json = ?, external_effect_state = CASE WHEN ? THEN 'unknown' ELSE external_effect_state END, updated_at = ? WHERE run_id = ? AND attempt_id = ? AND stop_fence = 0 AND phase NOT IN ('succeeded','failed','stopped')",
          )
          .run(canonicalJson(result), unknown ? 1 : 0, new Date().toISOString(), runId, attemptId)
          .changes === 1,
    );
  }

  markExternalUnknown(runId: string, attemptId: string): void {
    this.atomic(() =>
      this.db
        .prepare(
          "UPDATE executions SET external_effect_state = 'unknown' WHERE run_id = ? AND attempt_id = ?",
        )
        .run(runId, attemptId),
    );
  }

  resetUnreleased(runId: string, attemptId: string): void {
    this.atomic(() => {
      this.db
        .prepare(
          "UPDATE executions SET phase = 'queued', supervisor_marker = NULL, workspace_path = NULL, pid = NULL, pgid = NULL, supervisor_pid = NULL WHERE run_id = ? AND attempt_id = ? AND stop_fence = 0 AND phase IN ('queued', 'preparing')",
        )
        .run(runId, attemptId);
      this.db
        .prepare(
          "UPDATE outbox SET state = 'pending' WHERE run_id = ? AND attempt_id = ? AND kind = 'start' AND state = 'dispatched'",
        )
        .run(runId, attemptId);
    });
  }

  experimentDigest(runId: string): string | undefined {
    const row = this.db
      .prepare('SELECT experiment_spec_digest FROM runs WHERE run_id = ?')
      .get(runId);
    return typeof row?.experiment_spec_digest === 'string' ? row.experiment_spec_digest : undefined;
  }

  hasRun(runId: string): boolean {
    return this.db.prepare('SELECT 1 FROM runs WHERE run_id = ?').get(runId) !== undefined;
  }

  gitPin(repoKey: string, commit: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT object_ref FROM pins WHERE object_kind = 'git_ref' AND object_ref LIKE ? ORDER BY pin_id LIMIT 1",
      )
      .get(`${repoKey}:%:${commit}`);
    return row ? String(row.object_ref) : undefined;
  }

  hasGitRepoPin(repoKey: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM pins WHERE object_kind = 'git_ref' AND object_ref LIKE ? LIMIT 1")
      .get(`${repoKey}:%`);
    return row !== undefined;
  }

  executionKind(runId: string, attemptId: string): string | undefined {
    const row = this.db
      .prepare('SELECT execution_kind FROM executions WHERE run_id = ? AND attempt_id = ?')
      .get(runId, attemptId);
    return row ? String(row.execution_kind) : undefined;
  }

  isolate(runId: string, attemptId: string, note: string): void {
    this.atomic(() => {
      this.db
        .prepare(
          "UPDATE executions SET phase = 'needs_recovery', recovery_note = ?, updated_at = ? WHERE run_id = ? AND attempt_id = ? AND phase NOT IN ('succeeded', 'failed', 'stopped')",
        )
        .run(note, new Date().toISOString(), runId, attemptId);
    });
  }

  resetRouter(runId: string, attemptId: string): void {
    this.atomic(() => {
      this.db
        .prepare(
          "UPDATE executions SET phase = 'queued' WHERE run_id = ? AND attempt_id = ? AND execution_kind = 'in_process' AND stop_fence = 0 AND phase = 'preparing'",
        )
        .run(runId, attemptId);
      this.db
        .prepare(
          "UPDATE outbox SET state = 'pending' WHERE run_id = ? AND attempt_id = ? AND kind = 'start' AND state = 'dispatched' AND EXISTS (SELECT 1 FROM executions WHERE run_id = ? AND attempt_id = ? AND phase = 'queued' AND stop_fence = 0)",
        )
        .run(runId, attemptId, runId, attemptId);
    });
  }

  finishOutbox(runId: string, intentId: string, head: number): void {
    this.atomic(() => {
      this.db
        .prepare(
          "UPDATE outbox SET state = 'completed', completed_event_seq = ?, updated_at = ? WHERE run_id = ? AND intent_id = ?",
        )
        .run(head, new Date().toISOString(), runId, intentId);
    });
  }

  private updateHead(options: CommitOptions, timestamp: string): void {
    const { before, after } = options;
    const facts = after.facts;
    const origin = facts.baseline.forkOrigin;
    if (!before) {
      if (this.db.prepare('SELECT 1 FROM runs WHERE run_id = ?').get(facts.runId)) {
        throw new RpcFault('run_id_conflict');
      }
      this.db
        .prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          facts.runId,
          facts.status,
          facts.baseline.runMode,
          facts.bundle.bundleDigest,
          origin?.sourceRunId ?? null,
          origin?.sourceCheckpointId ?? null,
          origin?.sourceEventSeq ?? null,
          origin?.proposalId ?? null,
          options.experimentSpecDigest ?? null,
          facts.eventSeq,
          timestamp,
          timestamp,
        );
      return;
    }
    const changed = this.db
      .prepare(
        'UPDATE runs SET status = ?, head_event_seq = ?, updated_at = ? WHERE run_id = ? AND head_event_seq = ?',
      )
      .run(facts.status, facts.eventSeq, timestamp, facts.runId, before.facts.eventSeq);
    if (changed.changes !== 1) {
      throw new RpcFault('stale_conflict');
    }
  }

  private insertIntent(runId: string, intent: ActionIntent, seq: number, timestamp: string): void {
    this.db
      .prepare('INSERT INTO outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)')
      .run(
        runId,
        intent.id,
        intent.kind,
        'attemptId' in intent ? intent.attemptId : null,
        'gateInstanceId' in intent ? intent.gateInstanceId : null,
        canonicalJson(intent),
        'pending',
        seq,
        timestamp,
      );
    if (intent.kind === 'start') {
      const { envelope } = intent;
      this.db
        .prepare(`INSERT INTO executions (run_id, attempt_id, start_intent_id, execution_kind,
        runner_id, runner_version, envelope_digest, launch_token, phase, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`)
        .run(
          runId,
          intent.attemptId,
          intent.id,
          envelope.plugin.id === 'builtin:router' ? 'in_process' : 'process_group',
          envelope.plugin.id,
          envelope.plugin.version,
          envelope.envelopeDigest,
          randomUUID(),
          timestamp,
        );
    }
    if (intent.kind === 'stop') {
      const changed = this.db
        .prepare(
          `UPDATE executions SET stop_fence = 1, phase = 'stopping', stop_reason = ?, updated_at = ? WHERE run_id = ? AND attempt_id = ?`,
        )
        .run(intent.reason, timestamp, runId, intent.attemptId);
      if (changed.changes !== 1) {
        throw new Error('Missing execution for stop intent');
      }
      this.db
        .prepare(
          `UPDATE outbox SET state = 'superseded', updated_at = ? WHERE run_id = ? AND attempt_id = ? AND kind = 'start' AND state = 'pending'`,
        )
        .run(timestamp, runId, intent.attemptId);
    }
  }

  private completeIntent(options: CommitOptions, timestamp: string): void {
    const intent = options.completed;
    if (!intent) {
      return;
    }
    const facts = options.after.facts;
    this.db
      .prepare(
        "UPDATE outbox SET state = 'completed', completed_event_seq = ?, updated_at = ? WHERE run_id = ? AND intent_id = ?",
      )
      .run(facts.eventSeq, timestamp, facts.runId, intent.id);
    if (intent.kind === 'start' || intent.kind === 'stop') {
      const status = facts.attempts[intent.attemptId]?.status;
      if (status === 'succeeded' || status === 'failed' || status === 'stopped') {
        const changed = this.db
          .prepare(
            "UPDATE executions SET phase = ?, updated_at = ? WHERE run_id = ? AND attempt_id = ? AND (stop_fence = 0 OR ? = 'stopped')",
          )
          .run(status, timestamp, facts.runId, intent.attemptId, status);
        if (changed.changes !== 1) {
          throw new Error('Execution result conflicts with stop fence');
        }
        if (status === 'stopped') {
          this.db
            .prepare(
              "UPDATE outbox SET state = 'completed', completed_event_seq = ?, updated_at = ? WHERE run_id = ? AND attempt_id = ? AND kind = 'start' AND state = 'dispatched'",
            )
            .run(facts.eventSeq, timestamp, facts.runId, intent.attemptId);
        }
      }
    }
  }

  commit(options: CommitOptions): void {
    const timestamp = new Date().toISOString();
    const { before, after } = options;
    this.atomic(() => {
      if (options.receipt && this.receipt(options.receipt.scope, options.receipt.key)) {
        throw new RpcFault('idempotency_conflict');
      }
      this.updateHead(options, timestamp);
      const insert = this.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)');
      for (const event of after.events.slice(before?.events.length ?? 0)) {
        insert.run(
          after.facts.runId,
          event.eventSeq,
          event.kind,
          event.occurredAt,
          event.idSeqAfter,
          canonicalJson(event),
        );
      }
      this.completeIntent(options, timestamp);
      for (const intent of options.intents) {
        this.insertIntent(after.facts.runId, intent, after.facts.eventSeq, timestamp);
      }
      for (const pin of options.pins ?? []) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO pins (owner_kind, owner_id, object_kind, object_ref, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(pin.ownerKind, pin.ownerId, pin.objectKind, pin.objectRef, timestamp);
      }
      if (options.receipt) {
        this.insertReceipt(options.receipt, timestamp);
      }
    });
  }

  private bridgeParentAllowsStart(parent: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM runs JOIN parallel_cohorts USING(run_id) WHERE run_id = ? AND status = 'running' AND EXISTS (SELECT 1 FROM events WHERE run_id = ? AND kind = 'RunInitializedLangGraphBridgeV1') AND NOT EXISTS (SELECT 1 FROM parallel_facts WHERE run_id = ? AND json_extract(fact_json, '$.kind') = 'cancel')",
        )
        .get(parent, parent, parent),
    );
  }

  /** Synchronous read before invoking a stock bridge builtin or committing its result. */
  canExecuteClaimedBridgeStart(
    snapshot: RunSnapshot,
    intent: Extract<ActionIntent, { kind: 'start' }>,
  ): boolean {
    const runId = snapshot.facts.runId;
    const parent = bridgeParentFor(runId);
    if (
      !parent ||
      snapshot.events[0]?.kind !== 'RunInitializedLangGraphBridgeV1' ||
      snapshot.facts.attempts[intent.attemptId]?.status !== 'running' ||
      !this.bridgeParentAllowsStart(parent)
    )
      return false;
    const execution = this.execution(runId, intent.attemptId);
    return (
      execution?.phase === 'preparing' &&
      execution.stop_fence === 0 &&
      execution.start_intent_id === intent.id &&
      execution.execution_kind === 'in_process' &&
      intent.envelope.plugin.id === 'builtin:router' &&
      intent.envelope.plugin.version === 1
    );
  }

  claimStart(snapshot: RunSnapshot, intent: Extract<ActionIntent, { kind: 'start' }>): boolean {
    const { facts } = snapshot;
    if (facts.attempts[intent.attemptId]?.status !== 'running') {
      return false;
    }
    return this.atomic(() => {
      const timestamp = new Date().toISOString();
      const parent = bridgeParentFor(facts.runId);
      if (parent) {
        if (
          !this.bridgeParentAllowsStart(parent) ||
          snapshot.events[0]?.kind !== 'RunInitializedLangGraphBridgeV1'
        )
          return false;
      }
      const claimed = this.db
        .prepare(
          `UPDATE outbox SET state = 'dispatched', updated_at = ? WHERE run_id = ? AND intent_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM executions WHERE run_id = ? AND attempt_id = ? AND stop_fence = 0 AND phase = 'queued') AND EXISTS (SELECT 1 FROM runs WHERE run_id = ? AND head_event_seq = ?)`,
        )
        .run(
          timestamp,
          facts.runId,
          intent.id,
          facts.runId,
          intent.attemptId,
          facts.runId,
          facts.eventSeq,
        );
      if (claimed.changes !== 1) {
        return false;
      }
      const updated = this.db
        .prepare(
          "UPDATE executions SET phase = 'preparing', updated_at = ? WHERE run_id = ? AND attempt_id = ? AND phase = 'queued' AND stop_fence = 0",
        )
        .run(timestamp, facts.runId, intent.attemptId);
      if (updated.changes !== 1) {
        throw new Error('Execution claim lost');
      }
      return true;
    });
  }
}
