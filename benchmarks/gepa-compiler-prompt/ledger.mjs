import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../../packages/kernel/dist/index.js';

export const limits = Object.freeze({ dev: 8, reflect: 2, baseline: 1, proposed: 1 });

export function lockDirectory(directory) {
  const owner = new DatabaseSync(join(directory, 'owner.sqlite'));
  try {
    owner.exec('BEGIN IMMEDIATE');
  } catch (error) {
    owner.close();
    throw new Error('Another experiment owner is using this state directory', { cause: error });
  }
  return () => owner.close();
}

export class Ledger {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA synchronous = FULL;
      PRAGMA journal_mode = DELETE;
      CREATE TABLE IF NOT EXISTS frozen (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS charges (
        kind TEXT NOT NULL,
        slot INTEGER NOT NULL,
        request TEXT NOT NULL,
        result TEXT,
        PRIMARY KEY (kind, slot)
      );
      CREATE TABLE IF NOT EXISTS proposals (
        sequence INTEGER PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        prompt TEXT NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  read(name) {
    const row = this.db.prepare('SELECT value FROM frozen WHERE name = ?').get(name);
    return row && JSON.parse(row.value);
  }

  freeze(name, data) {
    const encoded = canonicalJson(data);
    this.db.prepare('INSERT OR IGNORE INTO frozen VALUES (?, ?)').run(name, encoded);
    assert.equal(
      this.db.prepare('SELECT value FROM frozen WHERE name = ?').get(name).value,
      encoded,
      `Frozen experiment state changed: ${name}`,
    );
    return data;
  }

  rows(kind) {
    return this.db
      .prepare('SELECT * FROM charges WHERE kind = ? ORDER BY slot')
      .all(kind)
      .map(row => ({
        slot: row.slot,
        request: JSON.parse(row.request),
        result: row.result === null ? undefined : JSON.parse(row.result),
      }));
  }

  reserve(kind, request) {
    assert(Object.hasOwn(limits, kind), 'Unknown budget');
    // A single SQLite statement durably charges the slot before handing it to a caller.
    // An interrupted launch still spends its slot; no failed request receives a refund.
    const row = this.db
      .prepare(`
      INSERT INTO charges (kind, slot, request)
      SELECT ?, COUNT(*) + 1, ? FROM charges WHERE kind = ?
      HAVING COUNT(*) < ? RETURNING slot
    `)
      .get(kind, canonicalJson(request), kind, limits[kind]);
    return row?.slot;
  }

  finish(kind, slot, result) {
    const update = this.db
      .prepare('UPDATE charges SET result = ? WHERE kind = ? AND slot = ? AND result IS NULL')
      .run(canonicalJson(result), kind, slot);
    assert.equal(update.changes, 1, 'Charge already completed or missing');
  }

  spent() {
    return Object.fromEntries(Object.keys(limits).map(kind => [kind, this.rows(kind).length]));
  }

  recordProposal(digest, prompt) {
    this.db
      .prepare('INSERT OR IGNORE INTO proposals (digest, prompt) VALUES (?, ?)')
      .run(digest, prompt);
  }

  proposals() {
    return this.db.prepare('SELECT * FROM proposals ORDER BY sequence').all();
  }
}
