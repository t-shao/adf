import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import type { MemorySelection } from '../memory/ledger.js';
import type { RevisionAsset } from './assets.js';
import type { evaluateHoldouts, FrozenHoldout } from './gate.js';
import type { StrategyRule } from './strategy.js';

export interface RsiProposal {
  readonly kind: 'proposal';
  readonly target: string;
  readonly parent: string | null;
  readonly scope: MemorySelection;
  readonly basis: StrategyRule | 'observations';
  readonly evidenceDigest: string;
  readonly documentIds: readonly string[];
  readonly assets: readonly RevisionAsset[];
  readonly tests: readonly FrozenHoldout[];
}

export interface RsiReview {
  readonly kind: 'review';
  readonly target: string;
  readonly proposalId: string;
  readonly verdict: 'reject' | 'requires_owner_review';
  readonly results: ReturnType<typeof evaluateHoldouts>;
}

export interface OwnerDecision {
  readonly owner: string;
  readonly reason: string;
}

export interface RsiRelease {
  readonly kind: 'publish' | 'rollback';
  readonly target: string;
  readonly parent: string | null;
  readonly revision: number;
  readonly active: string | null;
  readonly decision: OwnerDecision;
  /** Review approved on publication, or exact release withdrawn on rollback. */
  readonly subject: string;
}

type Entry = RsiProposal | RsiReview | RsiRelease;
const identity = (entry: Entry) => digest(['adf.rsi/v1', entry]);

export function initializeJournal(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rsi_events (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
      at INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS rsi_history ON rsi_events(target,seq);
    CREATE UNIQUE INDEX IF NOT EXISTS rsi_verdict
      ON rsi_events(json_extract(body,'$.proposalId')) WHERE kind='review';
  `);
}

export function append<T extends Entry>(db: DatabaseSync, entry: T) {
  const id = identity(entry);
  const result = db
    .prepare(`INSERT INTO rsi_events(id,target,kind,at,body) VALUES(?,?,?,?,?)
    ON CONFLICT DO NOTHING`)
    .run(id, entry.target, entry.kind, Date.now(), canonicalJson(entry));
  if (!result.changes) {
    if (!db.prepare('SELECT 1 FROM rsi_events WHERE id=?').get(id))
      throw new Error('RSI proposal already has a final review');
    read(db, id);
  }
  return { ...entry, id };
}

export function read(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT target,kind,body FROM rsi_events WHERE id=?').get(id);
  if (!row) throw new Error('Unknown RSI record');
  const entry: Entry = JSON.parse(String(row.body));
  if (identity(entry) !== id || entry.kind !== row.kind || entry.target !== row.target)
    throw new Error('RSI journal integrity mismatch');
  return { ...entry, id };
}

export function head(db: DatabaseSync, target: string) {
  const row = db
    .prepare(`SELECT id FROM rsi_events WHERE target=?
    AND kind IN ('publish','rollback') ORDER BY seq DESC LIMIT 1`)
    .get(target);
  if (!row) return;
  const entry = read(db, String(row.id));
  if (entry.kind !== 'publish' && entry.kind !== 'rollback') throw new Error('Invalid release');
  return entry;
}

export function proposal(db: DatabaseSync, id: string, target: string) {
  const entry = read(db, id);
  if (entry.kind !== 'proposal' || entry.target !== target) throw new Error('Invalid RSI proposal');
  return entry;
}
