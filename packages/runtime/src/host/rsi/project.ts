import type { DatabaseSync } from 'node:sqlite';
import { computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import { traceOperation } from '../../observability/tracing.js';
import { developmentExport, type FeedbackLedger, type MemorySelection } from '../memory/ledger.js';
import {
  declaredTopics,
  fields,
  type MemoryPolicy,
  memoryTopics,
  strategyIds,
} from '../memory/policy.js';
import { type AssetChange, materialize, type RsiTarget, revise, targetKey } from './assets.js';
import { evaluateHoldouts, freezeHoldouts, type Holdout, type HoldoutPair } from './gate.js';
import {
  append,
  head,
  initializeJournal,
  type OwnerDecision,
  proposal,
  type RsiProposal,
  type RsiRelease,
  type RsiReview,
  read,
} from './journal.js';
import { assessMeasurements, type StrategyRule } from './strategy.js';

export interface RsiRequest {
  readonly target: RsiTarget;
  readonly topics: readonly string[];
  /** Observations are an owner hypothesis, not a measured strategy claim. */
  readonly basis: StrategyRule | 'observations';
  readonly change: AssetChange;
  readonly summary: string;
  readonly holdouts: readonly Holdout[];
}

function approval(input: OwnerDecision) {
  const decision = normalizeJsonValue(input);
  if (
    !fields(decision, ['owner', 'reason']) ||
    ![decision.owner, decision.reason].every(
      value => typeof value === 'string' && value.trim() && value.length <= 512,
    )
  )
    throw new Error('Explicit owner approval and reason required');
  return decision;
}

function assertCurrent(draft: RsiProposal, release: ReturnType<typeof head>) {
  if ((release?.id ?? null) !== draft.parent) throw new Error('Stale RSI proposal');
}

function activeAssets(db: DatabaseSync, release?: RsiRelease) {
  return release?.active ? proposal(db, release.active, release.target).assets : [];
}

/** Trusted owner API only. No runner, network request, model or automatic publication. */
export class ProjectRsi {
  constructor(
    private readonly policy: MemoryPolicy,
    private readonly ledger: FeedbackLedger,
  ) {
    ledger.transaction(initializeJournal);
  }

  private evidence(scope: MemorySelection, basis: RsiRequest['basis']) {
    if (basis !== 'observations') strategyIds([basis.strategy], this.policy.strategyMetrics ?? []);
    return this.ledger.development(
      scope,
      basis === 'observations' ? {} : { strategy: basis.strategy },
    );
  }

  assess(scope: MemorySelection, rule: StrategyRule) {
    return traceOperation('rsi', 'assess', span => {
      const result = assessMeasurements(
        { ...scope, project: this.policy.project, rule },
        this.evidence(scope, rule),
      );
      span.setAttribute('adf.outcome', result.eligible ? 'eligible' : 'ineligible');
      return result;
    });
  }

  private checkEvidence(draft: RsiProposal) {
    // Each row authenticates its canonical body. Checking the ordered IDs detects additions,
    // withdrawals and corrections without re-encoding the complete export.
    let index = 0;
    for (const { id } of this.evidence(draft.scope, draft.basis)) {
      if (id !== draft.documentIds[index]) throw new Error('Development evidence changed');
      index++;
    }
    if (index !== draft.documentIds.length) throw new Error('Development evidence changed');
    this.ledger.assertUnseen(
      draft.tests.map(test => test.taskDigest),
      draft.tests.map(test => test.plan.gate.evalSpecDigest),
    );
  }

  propose(input: RsiRequest) {
    const { target, topics, basis, summary, change, holdouts } = normalizeJsonValue(input);
    const { workflow, role, node } = target;
    const key = targetKey(this.policy.project, target);
    const scope = { workflow, role, topics: memoryTopics(topics, this.policy.topics) };
    const hasMemory = node.config.memory !== undefined;
    if (hasMemory && digest(declaredTopics(node, this.policy.topics)) !== digest(scope.topics))
      throw new Error('RSI scope must match node topics');
    if (holdouts.some(test => (test.memoryDigest !== undefined) !== hasMemory))
      throw new Error('RSI holdouts must pin the declared memory input');
    return traceOperation('rsi', 'propose', () => {
      // Build the candidate on a consistent read snapshot without holding the writer lock.
      const draft = this.ledger.transaction<RsiProposal>(db => {
        const documents = [...this.evidence(scope, basis)];
        if (basis !== 'observations') {
          const result = assessMeasurements(
            { ...scope, project: this.policy.project, rule: basis },
            documents,
          );
          if (!result.eligible) throw new Error(`Ineligible strategy: ${result.reason}`);
        }
        if (!documents.length || documents.some(item => !item.document.taskDigest))
          throw new Error('RSI requires task-bound development evidence');
        const batch = developmentExport(documents);
        const release = head(db, key);
        const parent = release?.id ?? null;
        const previous = activeAssets(db, release);
        const assets = revise(node, previous, change, (release?.revision ?? 0) + 1);
        const variants = {
          baseline: digest(materialize(node, previous).node),
          proposed: digest(materialize(node, assets).node),
        };
        const tests = freezeHoldouts(
          {
            kind: change.kind,
            variants,
            summary,
            evidenceRunIds: batch.evidenceRunIds,
            binding: digest([key, parent, scope, basis, batch.digest, variants, summary, holdouts]),
          },
          holdouts,
        );
        return {
          kind: 'proposal',
          target: key,
          parent,
          scope,
          basis,
          evidenceDigest: batch.digest,
          documentIds: documents.map(item => item.id),
          assets,
          tests,
        };
      }, 'read');
      return this.ledger.transaction(db => {
        assertCurrent(draft, head(db, key));
        this.checkEvidence(draft);
        return append(db, draft);
      });
    });
  }

  /** Only the controlled evaluation host should materialize an unpublished candidate. */
  variants(target: RsiTarget, proposalId: string) {
    return this.ledger.transaction(db => {
      const draft = proposal(db, proposalId, targetKey(this.policy.project, target));
      const release = head(db, draft.target);
      assertCurrent(draft, release);
      this.checkEvidence(draft);
      return {
        baseline: materialize(target.node, activeAssets(db, release)),
        proposed: materialize(target.node, draft.assets),
        tests: draft.tests,
      };
    }, 'read');
  }

  review(proposalId: string, pairs: readonly HoldoutPair[]) {
    return traceOperation('rsi', 'review', span =>
      this.ledger.transaction(db => {
        const draft = read(db, proposalId);
        if (draft.kind !== 'proposal') throw new Error('Expected RSI proposal');
        assertCurrent(draft, head(db, draft.target));
        this.checkEvidence(draft);
        const results = evaluateHoldouts(draft.tests, normalizeJsonValue(pairs));
        const verdict = results.every(test => test.decision === 'accept')
          ? 'requires_owner_review'
          : 'reject';
        span.setAttribute('adf.outcome', verdict);
        return append<RsiReview>(db, {
          kind: 'review',
          target: draft.target,
          proposalId,
          results,
          verdict,
        });
      }),
    );
  }

  /** The caller authenticated the owner for this exact review. Recheck inside the write transaction. */
  publish(reviewId: string, decision: OwnerDecision) {
    return traceOperation('rsi', 'publish', () =>
      this.ledger.transaction(db => {
        const review = read(db, reviewId);
        if (review.kind !== 'review' || review.verdict !== 'requires_owner_review')
          throw new Error('RSI review did not pass');
        const release = head(db, review.target);
        const approved = approval(decision);
        if (
          release?.kind === 'publish' &&
          release.subject === reviewId &&
          digest(release.decision) === digest(approved)
        )
          return release;
        const draft = proposal(db, review.proposalId, review.target);
        assertCurrent(draft, release);
        this.checkEvidence(draft);
        return append<RsiRelease>(db, {
          kind: 'publish',
          target: draft.target,
          parent: draft.parent,
          active: draft.id,
          revision: (release?.revision ?? 0) + 1,
          subject: reviewId,
          decision: approved,
        });
      }),
    );
  }

  rollback(releaseId: string, decision: OwnerDecision) {
    return traceOperation('rsi', 'rollback', () =>
      this.ledger.transaction(db => {
        const release = read(db, releaseId);
        const latest = head(db, release.target);
        const approved = approval(decision);
        if (
          latest?.kind === 'rollback' &&
          latest.subject === releaseId &&
          digest(latest.decision) === digest(approved)
        )
          return latest;
        if (
          (release.kind !== 'publish' && release.kind !== 'rollback') ||
          !release.active ||
          latest?.id !== releaseId
        )
          throw new Error('Expected active RSI release');
        const { parent } = proposal(db, release.active, release.target);
        const previous = parent ? read(db, parent) : undefined;
        if (previous && (previous.target !== release.target || !('active' in previous)))
          throw new Error('Invalid rollback target');
        return append<RsiRelease>(db, {
          kind: 'rollback',
          target: release.target,
          parent: releaseId,
          active: previous?.active ?? null,
          revision: release.revision + 1,
          subject: releaseId,
          decision: approved,
        });
      }),
    );
  }

  /** New runs require an explicit pin. Resumed runs read their own manifest and CAS. */
  resolve(target: RsiTarget, releaseId: string) {
    return traceOperation('rsi', 'resolve', () =>
      this.ledger.transaction(db => {
        const release = head(db, targetKey(this.policy.project, target));
        if (!release || release.id !== releaseId)
          throw new Error('Unknown or inactive RSI release');
        return materialize(target.node, activeAssets(db, release));
      }, 'read'),
    );
  }

  inspect(id: string) {
    return this.ledger.transaction(db => read(db, id), 'read');
  }

  history(target: RsiTarget) {
    const key = targetKey(this.policy.project, target);
    return this.ledger.transaction(
      db =>
        db
          .prepare('SELECT id,kind,at FROM rsi_events WHERE target=? ORDER BY seq DESC')
          .all(key)
          .map(row => ({ id: String(row.id), kind: String(row.kind), at: Number(row.at) })),
      'read',
    );
  }
}
