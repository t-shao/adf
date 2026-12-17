import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest } from '@adf/kernel';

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
export class NativeReceipts {
  #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS native_task_receipts (
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS native_decision_receipts (
        id TEXT NOT NULL, revision TEXT NOT NULL, binding TEXT NOT NULL,
        outcome TEXT NOT NULL, PRIMARY KEY(id,revision));`);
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

  /** The adapter may complete only when it has authoritative evidence. */
  finishTask(b: NativeReceiptBinding, result: unknown): void {
    const data = canonicalJson(result);
    if (data === undefined) throw new Error('Native task result must be JSON');
    this.#atomic(() => {
      const row = this.#task(b);
      if (!row) throw new Error('Native task not claimed');
      if (row.state === 'completed') {
        if (row.result !== data) {
          throw new Error('Native task result conflict');
        }
        return;
      }
      this.#db
        .prepare("UPDATE native_task_receipts SET state='completed',result=? WHERE id=?")
        .run(data, b.key);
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
