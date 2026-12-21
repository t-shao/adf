import type { DatabaseSync } from 'node:sqlite';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';

type Transaction = <T>(action: () => T) => T;
export interface Suggestion {
  readonly key: string;
  readonly text: string;
  readonly role?: string;
}
interface Row {
  id: string;
  body: string;
  role: string;
  created: string;
  attempt: string | null;
  call: number | null;
  phase: string | null;
  external_unknown: number | null;
  committed: string | null;
}
export type GuidanceState = 'pending' | 'reserved' | 'entered' | 'uncertain' | 'undelivered';

function state(message: Row, closed: boolean): GuidanceState {
  if (!message.attempt) return closed ? 'undelivered' : 'pending';
  if (message.external_unknown || message.phase === 'needs_recovery') return 'uncertain';
  if (message.committed === 'completed' && message.phase === 'succeeded') return 'entered';
  if (message.phase && message.phase !== 'preparing') return 'uncertain';
  return closed ? 'undelivered' : 'reserved';
}

/** An optional per-run journal in the receipt database. Empty claims also freeze on retry. */
export class GuidanceStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly atomic: Transaction,
    private readonly runId: string,
    private readonly roles: readonly string[],
    initialize: boolean,
  ) {
    if (!roles.length || roles.some(role => !role) || new Set(roles).size !== roles.length)
      throw new Error('Expected distinct guidance recipients');
    if (initialize)
      atomic(() => {
        db.exec(`CREATE TABLE guidance_run (id TEXT PRIMARY KEY,scope TEXT NOT NULL,closed INTEGER NOT NULL DEFAULT 0);
       CREATE TABLE guidance_calls (attempt TEXT PRIMARY KEY,role TEXT NOT NULL,call INTEGER NOT NULL,UNIQUE(role,call));
       CREATE TABLE guidance_messages (id TEXT PRIMARY KEY,body TEXT NOT NULL,role TEXT NOT NULL,created TEXT NOT NULL,
       attempt TEXT REFERENCES guidance_calls(attempt))`);
        db.prepare('INSERT INTO guidance_run (id,scope) VALUES (?,?)').run(runId, digest(roles));
      });
    if (db.prepare('SELECT scope FROM guidance_run WHERE id=?').get(runId)?.scope !== digest(roles))
      throw new Error('Invalid guidance journal scope');
  }

  private closed() {
    const row = this.db
      .prepare(
        `SELECT closed OR EXISTS(SELECT 1 FROM cancellations WHERE run_id=guidance_run.id) AS closed FROM guidance_run WHERE id=?`,
      )
      .get(this.runId);
    return row?.closed !== 0;
  }

  send({ key, text, role = this.roles[0]! }: Suggestion) {
    if (
      !key ||
      key.length > 160 ||
      !this.roles.includes(role) ||
      !text.trim() ||
      text.includes('\0') ||
      Buffer.byteLength(text) > 2048
    )
      throw new RpcFault('invalid_params', 'Invalid suggestion or recipient');
    const id = digest(['adf.suggestion/v1', this.runId, key]);
    return this.atomic(() => {
      const prior = this.db.prepare('SELECT role,body FROM guidance_messages WHERE id=?').get(id);
      if (prior) {
        if (prior.role !== role || prior.body !== text) throw new RpcFault('idempotency_conflict');
        return { id, role };
      }
      if (this.closed()) throw new RpcFault('stale_conflict', 'The run is closed');
      const count = this.db.prepare('SELECT COUNT(*) AS total FROM guidance_messages').get();
      const pending = this.db
        .prepare('SELECT COUNT(*) AS total FROM guidance_messages WHERE attempt IS NULL AND role=?')
        .get(role);
      if (Number(count?.total) >= 64 || Number(pending?.total) >= 8)
        throw new RpcFault('invalid_params', 'Suggestion limit reached');
      this.db
        .prepare('INSERT INTO guidance_messages (id,role,body,created) VALUES (?,?,?,?)')
        .run(id, role, text, new Date().toISOString());
      return { id, role };
    });
  }

  claim(role: string, attempt: string) {
    if (!this.roles.includes(role)) return [];
    return this.atomic(() => {
      const previous = this.db
        .prepare('SELECT role FROM guidance_calls WHERE attempt=?')
        .get(attempt);
      if (previous && previous.role !== role)
        throw new Error('Guidance operation identity conflict');
      if (!previous) {
        if (this.closed()) throw new RpcFault('stale_conflict');
        this.db
          .prepare(
            'INSERT INTO guidance_calls SELECT ?,?,COUNT(*)+1 FROM guidance_calls WHERE role=?',
          )
          .run(attempt, role, role);
        this.db
          .prepare('UPDATE guidance_messages SET attempt=? WHERE attempt IS NULL AND role=?')
          .run(attempt, role);
      }
      return this.db
        .prepare('SELECT id,body AS text FROM guidance_messages WHERE attempt=? ORDER BY rowid')
        .all(attempt) as { id: string; text: string }[];
    });
  }

  close() {
    this.atomic(() =>
      this.db.prepare('UPDATE guidance_run SET closed=1 WHERE id=?').run(this.runId),
    );
  }

  read(terminal = false) {
    const rows = this.db
      .prepare(`SELECT m.*, c.call, p.phase,p.external_unknown,t.state AS committed FROM guidance_messages m
     LEFT JOIN guidance_calls c ON m.attempt=c.attempt
     LEFT JOIN process_receipts p ON p.run_id=? AND p.attempt_id=m.attempt
     LEFT JOIN task_receipts t ON t.id=p.start_intent_id ORDER BY m.rowid`)
      .all(this.runId) as unknown as Row[];
    const closed = terminal || this.closed();
    return {
      roles: this.roles,
      closed,
      messages: rows.map(row => ({
        id: row.id,
        role: row.role,
        text: row.body,
        created: row.created,
        state: state(row, closed),
        ...(row.call !== null ? { call: row.call } : {}),
      })),
    };
  }
}
