import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import type { MemorySelection } from '../feedback/evidence.js';
import type { FeedbackLedger } from '../feedback/ledger.js';
import type { RevisionAsset } from './assets.js';
import type { evaluateHoldouts, FrozenHoldout, HoldoutPair, holdoutImpact } from './gate.js';
import type { Hypothesis } from './hypothesis.js';
import {
  allocate,
  beginTrial,
  closeTrial,
  hasRsiTable,
  initializeSamples,
  type StudySplit,
  saveReceipt,
} from './samples.js';
import type { StrategyRule } from './strategy.js';

export interface RsiProposal {
  readonly kind: 'proposal';
  readonly planId?: string;
  readonly hypothesis?: Hypothesis;
  readonly editBytes?: number;
  readonly split?: StudySplit;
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
  readonly impact?: ReturnType<typeof holdoutImpact>;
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

/** Withdrawal is permanent for this approved revision, including its rollback aliases. */
export interface RsiRevocation {
  readonly kind: 'revoke';
  readonly target: string;
  readonly subject: string;
  readonly proposal: string;
  readonly decision: OwnerDecision;
  readonly blockedHead?: string;
}

type Entry = RsiProposal | RsiReview | RsiRelease | RsiRevocation;
const identity = (entry: Entry) => digest(['adf.rsi/v1', entry]);

function initializeJournal(db: DatabaseSync) {
  initializeSamples(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS rsi_events (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
      at INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS rsi_history ON rsi_events(target,seq);
    CREATE UNIQUE INDEX IF NOT EXISTS rsi_revocation
      ON rsi_events(json_extract(body,'$.proposal')) WHERE kind='revoke';
    CREATE UNIQUE INDEX IF NOT EXISTS rsi_validations
      ON rsi_events(json_extract(body,'$.planId')) WHERE kind='proposal';
    CREATE UNIQUE INDEX IF NOT EXISTS rsi_verdict
      ON rsi_events(json_extract(body,'$.proposalId')) WHERE kind='review';
  `);
}

/** The same transaction protects the evidence read and the publication decision.
 * Business logic only receives a read-only evidence source and an append-only journal. */
export function openRsiStore(
  ledger: Pick<
    FeedbackLedger,
    'development' | 'overlaps' | 'transaction' | 'readOnly' | 'snapshot'
  >,
) {
  if (!ledger.readOnly) ledger.transaction(initializeJournal);
  return {
    development: ledger.development.bind(ledger),
    snapshot: ledger.snapshot.bind(ledger),
    overlaps: ledger.overlaps.bind(ledger),
    transaction<T>(body: (journal: Journal) => T, mode: 'read' | 'write' = 'write') {
      return ledger.transaction(db => body(new Journal(db)), mode);
    },
  };
}

class Journal {
  constructor(private readonly db: DatabaseSync) {}

  registerSplit(split: StudySplit) {
    // Restoring the exact roster is read-only. Never release or rewrite an existing claim.
    const row = this.db
      .prepare('SELECT proposal FROM rsi_samples WHERE task=?')
      .get(split.final[0]!.taskDigest);
    if (row?.proposal) {
      const draft = this.read(String(row.proposal));
      if (draft.kind === 'proposal' && draft.split && digest(draft.split) === digest(split)) return;
    }
    allocate(this.db, split, []);
  }

  /** Preview is advisory. Allocation under the write lock remains authoritative. */
  available(plan: string, tasks: readonly string[]) {
    if (!hasRsiTable(this.db, 'rsi_samples')) return true;
    return !this.db
      .prepare(`SELECT 1 FROM rsi_samples AS sample
      LEFT JOIN rsi_events AS draft ON draft.id=sample.proposal
      WHERE (sample.task IN (SELECT value FROM json_each($keys))
          OR sample.source IN (SELECT value FROM json_each($keys))) AND
        (sample.phase!='final' OR (sample.proposal IS NOT NULL AND json_extract(draft.body,'$.planId') IS NOT $plan))
      LIMIT 1`)
      .get({ $keys: canonicalJson(tasks), $plan: plan });
  }

  /** Reviews follow proposals in the append-only log. Read newest first so each
   * proposal can use the verified review or report its still-pending receipts. */
  timeline(target: string) {
    if (!hasRsiTable(this.db, 'rsi_events')) return [];
    const pending = hasRsiTable(this.db, 'rsi_samples')
      ? this.db.prepare('SELECT started,proof FROM rsi_samples WHERE task=? AND proposal=?')
      : undefined;
    const reviews = new Map<string, RsiReview['results']>();
    const events = this.db
      .prepare('SELECT id,target,kind,at,body FROM rsi_events WHERE target=? ORDER BY seq DESC')
      .iterate(target);
    return Array.from(events, row => {
      const entry = { ...this.decode(String(row.id), row), at: Number(row.at) };
      if (entry.kind === 'review') reviews.set(entry.proposalId, entry.results);
      if (entry.kind !== 'proposal') return entry;
      const results = reviews.get(entry.id);
      const progress = entry.tests.map(({ taskDigest }, index) => {
        const result = results?.[index];
        if (result) return { taskDigest, state: 'reviewed' as const, proof: result.proof };
        const sample = pending?.get(taskDigest, entry.id);
        if (!sample) return { taskDigest, state: 'unknown' as const };
        if (sample.proof)
          return { taskDigest, state: 'received' as const, proof: String(sample.proof) };
        return { taskDigest, state: sample.started ? ('claimed' as const) : ('reserved' as const) };
      });
      return { ...entry, progress };
    });
  }

  private openTrial(proposal: string) {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM rsi_events WHERE kind='review' AND json_extract(body,'$.proposalId')=?",
        )
        .get(proposal)
    )
      throw new Error('RSI proposal already has a final review');
  }

  beginTrial(proposal: string, task: string) {
    this.openTrial(proposal);
    return beginTrial(this.db, proposal, task);
  }

  saveReceipt(proposal: string, task: string, pair: HoldoutPair) {
    this.openTrial(proposal);
    saveReceipt(this.db, proposal, task, pair);
  }

  /** If either plan is strict, the candidate is locked regardless of submission order
   * or verdict. Recheck stored proposals too, including duplicates predating this rule. */
  private checkCandidate(draft: RsiProposal, self?: string) {
    const prior = this.db
      .prepare(`SELECT proposal.id, json_extract(verdict.body,'$.verdict') AS decision
      FROM rsi_events AS proposal LEFT JOIN rsi_events AS verdict
        ON verdict.kind='review' AND json_extract(verdict.body,'$.proposalId')=proposal.id
      WHERE proposal.kind='proposal' AND proposal.target=$target
        AND proposal.id IS NOT $self
        AND ($strict OR json_type(proposal.body,'$.split')='object'
          OR ($self IS NULL AND json_extract(verdict.body,'$.verdict')='reject'))
        AND json_extract(proposal.body,'$.evidenceDigest')=$evidence`)
      .iterate({
        $target: draft.target,
        $strict: Number(Boolean(draft.split)),
        $self: self ?? null,
        $evidence: draft.evidenceDigest,
      });
    const change = (entry: RsiProposal) =>
      digest([
        entry.tests[0]!.plan.variants.baseline,
        entry.assets.map(({ kind, id, digest }) => [kind, id, digest]),
      ]);
    const key = change(draft);
    for (const row of prior) {
      const previous = this.proposal(String(row.id), draft.target);
      if (change(previous) !== key) continue;
      if (row.decision === 'reject')
        throw new Error('Repeated rejected change on the same development evidence');
      throw new Error('Candidate already reserved for final validation');
    }
  }

  appendProposal(draft: RsiProposal) {
    const id = identity(draft);
    if (this.db.prepare('SELECT 1 FROM rsi_events WHERE id=?').get(id))
      return this.proposal(id, draft.target);
    this.checkCandidate(draft);
    const proposal = this.append(draft);
    allocate(
      this.db,
      draft.split,
      draft.tests.map(test => test.taskDigest),
      proposal.id,
    );
    const pin = this.db.prepare('UPDATE rsi_samples SET spec=? WHERE task=? AND proposal=?');
    for (const test of draft.tests)
      pin.run(test.plan.gate.evalSpecDigest, test.taskDigest, proposal.id);
    return proposal;
  }

  appendReview(entry: RsiReview) {
    // A replay must keep the original approval ID, including pre-aggregate v1 reviews.
    const { impact: _impact, ...original } = entry;
    const exists = this.db.prepare('SELECT 1 FROM rsi_events WHERE id=?').get(identity(original));
    const review = exists ? original : entry;
    if (!this.db.prepare('SELECT 1 FROM rsi_events WHERE id=?').get(identity(review))) {
      this.openTrial(entry.proposalId);
      const draft = this.proposal(entry.proposalId, entry.target);
      for (const [index, test] of draft.tests.entries())
        closeTrial(
          this.db,
          draft.id,
          test.taskDigest,
          entry.results[index]!.proof,
          Boolean(draft.split),
        );
    }
    return this.append<RsiReview>(review);
  }

  append<T extends Entry>(entry: T) {
    const id = identity(entry);
    const result = this.db
      .prepare(`INSERT INTO rsi_events(id,target,kind,at,body) VALUES(?,?,?,?,?)
    ON CONFLICT DO NOTHING`)
      .run(id, entry.target, entry.kind, Date.now(), canonicalJson(entry));
    if (!result.changes) {
      if (!this.db.prepare('SELECT 1 FROM rsi_events WHERE id=?').get(id))
        throw new Error('RSI proposal already has a final review');
      this.read(id);
    }
    return { ...entry, id };
  }

  read(id: string) {
    const row = this.db.prepare('SELECT target,kind,body FROM rsi_events WHERE id=?').get(id);
    if (!row) throw new Error('Unknown RSI record');
    return this.decode(id, row);
  }

  private decode(id: string, row: Record<string, unknown>) {
    const entry: Entry = JSON.parse(String(row.body));
    if (identity(entry) !== id || entry.kind !== row.kind || entry.target !== row.target)
      throw new Error('RSI journal integrity mismatch');
    return { ...entry, id };
  }

  head(target: string) {
    if (!hasRsiTable(this.db, 'rsi_events')) return;
    const row = this.db
      .prepare(`SELECT id FROM rsi_events WHERE target=?
    AND kind IN ('publish','rollback') ORDER BY seq DESC LIMIT 1`)
      .get(target);
    if (!row) return;
    const entry = this.read(String(row.id));
    if (entry.kind !== 'publish' && entry.kind !== 'rollback') throw new Error('Invalid release');
    return entry;
  }

  proposal(id: string, target: string) {
    const entry = this.read(id);
    if (entry.kind !== 'proposal' || entry.target !== target)
      throw new Error('Invalid RSI proposal');
    return entry;
  }

  release(id: string, target?: string) {
    const entry = this.read(id);
    if (
      (entry.kind !== 'publish' && entry.kind !== 'rollback') ||
      (target !== undefined && entry.target !== target)
    )
      throw new Error('Invalid RSI release');
    return entry;
  }

  revocation(release: RsiRelease) {
    if (!release.active) return;
    const row = this.db
      .prepare(`SELECT id FROM rsi_events WHERE kind='revoke'
      AND json_extract(body,'$.proposal')=?`)
      .get(release.active);
    if (!row) return;
    const entry = this.read(String(row.id));
    if (
      entry.kind !== 'revoke' ||
      entry.target !== release.target ||
      entry.proposal !== release.active
    )
      throw new Error('Invalid RSI revocation');
    return entry;
  }

  activeAssets(release?: RsiRelease) {
    if (!release?.active) return [];
    if (this.revocation(release)) throw new Error('Revoked RSI version');
    return this.proposal(release.active, release.target).assets;
  }

  baseline(draft: RsiProposal & { id?: string }) {
    const release = this.head(draft.target);
    if ((release?.id ?? null) !== draft.parent) throw new Error('Stale RSI proposal');
    if (draft.id) this.checkCandidate(draft, draft.id);
    if (release && this.revocation(release)) throw new Error('Revoked RSI version');
    return release;
  }

  previous(release: RsiRelease) {
    let current: RsiRelease | undefined = release;
    while (current?.active) {
      const { parent } = this.proposal(current.active, current.target);
      if (!parent) return;
      const previous = this.release(parent, current.target);
      if (previous.revision >= current.revision) throw new Error('Invalid rollback target');
      if (!this.revocation(previous)) return previous.active;
      current = previous;
    }
  }

  history(target: string) {
    if (!hasRsiTable(this.db, 'rsi_events')) return [];
    return this.db
      .prepare('SELECT id,kind,at FROM rsi_events WHERE target=? ORDER BY seq DESC')
      .all(target)
      .map(row => ({ id: String(row.id), kind: String(row.kind), at: Number(row.at) }));
  }
}
