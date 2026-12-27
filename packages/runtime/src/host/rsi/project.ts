import { computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import { traceOperation } from '../../observability/tracing.js';
import { approvedMemory } from '../agent-inputs.js';
import {
  developmentExport,
  type MemorySelection,
  type SourcedFeedback,
} from '../feedback/evidence.js';
import {
  type FeedbackPolicy,
  fields,
  isDigest,
  memoryTopics,
  strategyIds,
} from '../feedback/scope.js';
import {
  type AssetChange,
  evaluationNode,
  materialize,
  type RsiTarget,
  revise,
  targetKey,
} from './assets.js';
import {
  compareHoldouts,
  evaluateHoldouts,
  freezeHoldouts,
  type Holdout,
  type HoldoutPair,
  holdoutImpact,
  ruleGate,
} from './gate.js';
import { checkHypothesis, type Hypothesis, validateHypothesis } from './hypothesis.js';
import type {
  OwnerDecision,
  openRsiStore,
  RsiProposal,
  RsiRelease,
  RsiRevocation,
} from './journal.js';
import { type ReflectionHost, type ReflectionRequest, reflect } from './reflection.js';
import { type RuleGate, RuleRegistry, type WorkflowRule } from './rules.js';
import { checkSplit, type StudySplit } from './samples.js';
import { assessMeasurements, type StrategyRule } from './strategy.js';

/** A bare digest retains the v1 current-head check. Historic use is always explicit. */
export type ReleaseSelector = string | { readonly version: string };

export interface RsiRequest {
  readonly target: RsiTarget;
  /** Required together for registered workflows. Legacy built-ins may opt in. */
  readonly hypothesis?: Hypothesis;
  readonly split?: StudySplit;
  /** CAS witness for an original Prompt/Skill, never persisted in this request. */
  readonly original?: string;
  readonly topics: readonly string[];
  /** Observations are an owner hypothesis, not a measured strategy claim. */
  readonly basis: StrategyRule | 'observations';
  readonly change: AssetChange;
  readonly summary: string;
  readonly holdouts: readonly (Holdout | Holdout<RuleGate>)[];
}

function plannedToken(token: string, cases: readonly { taskDigest: string; gate: unknown }[]) {
  return digest([token, cases.map(({ taskDigest, gate }) => ({ taskDigest, gate }))]);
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

function recent(documents: Iterable<SourcedFeedback>, limit: number) {
  const seen = new Set<string>();
  const rows = [];
  for (const row of documents) {
    const { document } = row;
    const { taskDigest, trial, implementation, reportDigest } = document;
    const result = trial
      ? [trial.nodeDigest, trial.candidateDigest, trial.outcome]
      : implementation
        ? [
            implementation.evalSpecDigest,
            implementation.candidateDigest,
            implementation.measurement ?? null,
          ]
        : reportDigest;
    const key = digest([taskDigest ?? null, result]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
    if (rows.length === limit) break;
  }
  return rows;
}

/** Trusted owner API only. No default model, network request or automatic publication. */
export class ProjectRsi {
  constructor(
    private readonly policy: FeedbackPolicy,
    private readonly store: ReturnType<typeof openRsiStore>,
  ) {}

  private readonly rules = new RuleRegistry();

  /** May be called before any development or selection runs. The roster is owner data. */
  registerSplit(input: StudySplit) {
    const split = normalizeJsonValue(input);
    checkSplit(split, []);
    this.store.transaction(journal => journal.registerSplit(split));
    return digest(split);
  }

  available(planId: string, tasks: readonly string[]) {
    return this.store.transaction(journal => journal.available(planId, tasks), 'read');
  }

  registerRule(target: RsiTarget, input: WorkflowRule) {
    return this.rules.register(targetKey(this.policy.project, target), input);
  }

  private evidence(scope: MemorySelection, basis: RsiRequest['basis']) {
    if (basis !== 'observations') strategyIds([basis.strategy], this.policy.strategyMetrics ?? []);
    return this.store.development(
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

  private stillSupported({ scope, basis, documentIds }: RsiProposal) {
    const current = this.evidence(scope, basis);
    if (basis === 'observations') {
      // There is no measurement rule with which to classify new observations.
      let index = 0;
      for (const { id } of current) {
        if (documentIds[index] !== id) return false;
        index++;
      }
      return index === documentIds.length;
    }
    // Later trials can corroborate the proposal, never replace a withdrawn source.
    const result = assessMeasurements(
      { ...scope, project: this.policy.project, rule: basis },
      current,
    );
    if (!result.eligible) return false;
    const supported = new Set(result.support.flatMap(candidate => candidate.documentIds));
    return documentIds.every(id => supported.has(id));
  }

  private checkEvidence(draft: RsiProposal) {
    if (!this.stillSupported(draft)) throw new Error('Development evidence changed');
    if (
      this.store.overlaps(
        draft.tests.map(test => test.taskDigest),
        draft.tests.map(test => test.plan.gate.evalSpecDigest),
      )
    )
      throw new Error('Holdout overlaps development evidence');
    const gate = ruleGate(draft.tests.map(test => test.plan));
    if (gate) return this.rules.lookup(draft.target, gate);
  }

  private targetScope(target: RsiTarget, topics: readonly string[]) {
    const { workflow, role, node } = target;
    const key = targetKey(this.policy.project, target);
    const scope = {
      workflow,
      role,
      topics: memoryTopics(topics, this.policy.topics),
      ...(target.contractDigest && { contractDigest: target.contractDigest }),
    };
    if (
      node.config.memory !== undefined &&
      digest(approvedMemory(node, this.policy, workflow, role).topics) !== digest(scope.topics)
    )
      throw new Error('RSI scope must match node topics');
    return { key, scope };
  }

  /** One explicit owner call. Read the same development inputs again after asynchronous
   * proposal/review. Never hold a project lock while a model or SDK is running. */
  async suggest(request: ReflectionRequest, host: ReflectionHost) {
    const input = normalizeJsonValue(request);
    if (
      !fields(input, ['target', 'topics', 'hypothesis', 'candidate', 'original']) ||
      !fields(input.target, ['workflow', 'role', 'node', 'contractDigest']) ||
      input.target.node.config.memory === undefined
    )
      throw new Error('Expected a development reflection request with Memory');
    const { key, scope } = this.targetScope(input.target, input.topics);
    const read = () =>
      this.store.transaction(journal => {
        const release = journal.head(key);
        if (release && journal.revocation(release)) throw new Error('Revoked RSI baseline');
        const documents = [...this.evidence(scope, 'observations')];
        const documentIds = documents.map(item => item.id);
        validateHypothesis(input.hypothesis, documentIds);
        const cited = input.hypothesis.evidence.map(id => documents.find(item => item.id === id)!);
        const selected = cited[0]!;
        const history = [
          ...cited,
          ...recent(documents, 20).filter(row => !cited.includes(row)),
        ].slice(0, 20);
        const snapshot = this.store.snapshot(selected.document.runId, scope.role);
        return {
          history,
          selected,
          scope,
          snapshot,
          documentIds,
          assets: journal.activeAssets(release),
          revision: (release?.revision ?? 0) + 1,
        };
      }, 'read');
    const state = read();
    const suggestion = await reflect(input, state, host);
    if (digest(read()) !== digest(state)) throw new Error('Development reflection inputs changed');
    return suggestion;
  }

  /** Read an exact development cohort and asset baseline before preparing any holdout. */
  private nomination(input: Omit<RsiRequest, 'holdouts'>) {
    const { target, topics, basis, summary, change, split, hypothesis } = input;
    if (
      !fields(input, [
        'target',
        'topics',
        'basis',
        'summary',
        'change',
        'holdouts',
        'split',
        'hypothesis',
        'original',
      ]) ||
      !fields(target, ['workflow', 'role', 'node', 'contractDigest']) ||
      ((target.contractDigest !== undefined || hypothesis !== undefined || split !== undefined) &&
        (!hypothesis || !split))
    )
      throw new Error('Expected one hypothesis and an owner validation split');
    const { node } = target;
    const { key, scope } = this.targetScope(target, topics);
    if (!summary.trim() || summary.length > 512) throw new Error('Invalid RSI summary');
    return this.store.transaction(journal => {
      const documents = [...this.evidence(scope, basis)];
      if (basis !== 'observations') {
        const result = assessMeasurements(
          { ...scope, project: this.policy.project, rule: basis },
          documents,
        );
        if (!result.eligible) return { eligible: false as const, reason: result.reason };
      }
      if (!documents.length || documents.some(item => !item.document.taskDigest))
        return { eligible: false as const, reason: 'missing_evidence' };
      if (split)
        checkSplit(
          split,
          documents.map(item => item.document.taskDigest!),
        );
      const batch = developmentExport(documents);
      const release = journal.head(key);
      const parent = release?.id ?? null;
      if (release && journal.revocation(release))
        return { eligible: false as const, reason: 'revoked' };
      const previous = journal.activeAssets(release);
      const assets = revise(node, previous, change, (release?.revision ?? 0) + 1);
      if (!assets) return { eligible: false as const, reason: 'unchanged' };
      const variants = {
        baseline: digest(materialize(evaluationNode(node), previous).node),
        proposed: digest(materialize(evaluationNode(node), assets).node),
      };
      const documentIds = documents.map(item => item.id);
      const claim = hypothesis
        ? checkHypothesis(hypothesis, documentIds, target, change, assets, previous, input.original)
        : undefined;
      const token = digest([
        key,
        parent,
        scope,
        basis,
        batch.digest,
        variants,
        summary,
        ...(claim ? [claim, split] : []),
      ]);
      return {
        eligible: true as const,
        token,
        claim,
        key,
        parent,
        scope,
        assets,
        variants,
        documentIds,
        evidenceDigest: batch.digest,
        evidenceRunIds: batch.evidenceRunIds,
      };
    }, 'read');
  }

  preview(
    input: Omit<RsiRequest, 'holdouts'>,
    cases?: readonly { taskDigest: string; gate: { evalSpecDigest: string } }[],
  ) {
    if (
      cases &&
      this.store.overlaps(
        cases.map(test => test.taskDigest),
        cases.map(test => test.gate.evalSpecDigest),
      )
    )
      return { eligible: false as const, reason: 'overlap' };
    if (input.split && cases)
      checkSplit(
        input.split,
        [],
        cases.map(test => test.taskDigest),
      );
    const planned = this.nomination(normalizeJsonValue(input));
    if (!planned.eligible) return planned;
    const { token, parent, documentIds, assets, variants } = planned;
    return {
      eligible: true as const,
      token: input.split && cases ? plannedToken(token, cases) : token,
      parent,
      documentIds,
      assets,
      variants,
      ...planned.claim,
    };
  }

  propose(input: RsiRequest, reservation?: { preview: string; planId: string }) {
    const request = normalizeJsonValue(input);
    const { target, basis, summary, change, holdouts } = request;
    if (request.split)
      checkSplit(
        request.split,
        [],
        holdouts.map(test => test.taskDigest),
      );
    const rule = ruleGate(holdouts);
    if (rule) this.rules.lookup(targetKey(this.policy.project, target), rule);
    if (
      holdouts.some(
        test => (test.memoryDigest !== undefined) !== (target.node.config.memory !== undefined),
      )
    )
      throw new Error('RSI holdouts must pin the declared memory input');
    return traceOperation('rsi', 'propose', () => {
      const planned = this.nomination(request);
      if (!planned.eligible) {
        if (planned.reason === 'unchanged')
          throw new Error('Invalid version or unchanged RSI asset');
        if (planned.reason === 'revoked') throw new Error('Revoked RSI version');
        if (planned.reason === 'missing_evidence')
          throw new Error('RSI requires task-bound development evidence');
        throw new Error(`Ineligible strategy: ${planned.reason}`);
      }
      const token = request.split ? plannedToken(planned.token, holdouts) : planned.token;
      if (reservation && (reservation.preview !== token || !isDigest(reservation.planId)))
        throw new Error('Stale RSI preview');
      const { key, parent, scope, variants, documentIds, assets, evidenceDigest, evidenceRunIds } =
        planned;
      const binding = [key, parent, scope, basis, evidenceDigest, variants, summary, holdouts];
      if (planned.claim && request.split) binding.push(digest([planned.claim, request.split]));
      if (reservation) binding.push(reservation.planId);
      const tests = freezeHoldouts(
        { kind: change.kind, variants, summary, evidenceRunIds, binding: digest(binding) },
        holdouts,
      );
      const draft: RsiProposal = {
        kind: 'proposal',
        ...planned.claim,
        ...(request.split && { split: request.split }),
        target: key,
        parent,
        scope,
        basis,
        evidenceDigest,
        documentIds,
        assets,
        tests,
        ...(reservation ? { planId: reservation.planId } : {}),
      };
      return this.store.transaction(journal => {
        journal.baseline(draft);
        this.checkEvidence(draft);
        return journal.appendProposal(draft);
      });
    });
  }

  /** Only the controlled evaluation host should materialize an unpublished candidate. */
  variants(target: RsiTarget, proposalId: string) {
    return this.store.transaction(journal => {
      const draft = journal.proposal(proposalId, targetKey(this.policy.project, target));
      const release = journal.baseline(draft);
      this.checkEvidence(draft);
      return {
        baseline: materialize(evaluationNode(target.node), journal.activeAssets(release)),
        proposed: materialize(evaluationNode(target.node), draft.assets),
        tests: draft.tests,
      };
    }, 'read');
  }

  /** At most one dispatch per final case. Unknown outcomes require a read-only receipt
   * recovery supplied by the owner, never another execution. No user code under the lock. */
  async runTrial(
    proposalId: string,
    taskDigest: string,
    dispatch: () => Promise<HoldoutPair>,
    recover?: () => Promise<HoldoutPair | undefined>,
  ) {
    const claim = this.store.transaction(journal => {
      const draft = journal.read(proposalId);
      if (draft.kind !== 'proposal' || !draft.tests.some(test => test.taskDigest === taskDigest))
        throw new Error('Expected a frozen final sample');
      journal.baseline(draft);
      this.checkEvidence(draft);
      return {
        ...journal.beginTrial(proposalId, taskDigest),
        test: draft.tests.find(test => test.taskDigest === taskDigest)!,
      };
    });
    if (claim.pair) return claim.pair;
    const receipt = claim.recover ? await recover?.() : await dispatch();
    if (!receipt)
      throw new Error(
        'Final sample already dispatched. Recover its original receipt or retire the plan',
      );
    const pair = normalizeJsonValue(receipt);
    compareHoldouts([claim.test], [pair], 'kind' in claim.test.plan.gate);
    this.store.transaction(journal => journal.saveReceipt(proposalId, taskDigest, pair));
    return pair;
  }

  review(proposalId: string, pairs: readonly HoldoutPair[]) {
    return traceOperation('rsi', 'review', span => {
      const { draft, rule } = this.store.transaction(journal => {
        const draft = journal.read(proposalId);
        if (draft.kind !== 'proposal') throw new Error('Expected RSI proposal');
        journal.baseline(draft);
        return { draft, rule: this.checkEvidence(draft) };
      }, 'read');
      // Trusted workflow code must not run under the shared project write lock.
      const verified = normalizeJsonValue(pairs);
      const results = evaluateHoldouts(draft.tests, verified, rule);
      const impact = holdoutImpact(draft.tests, verified);
      const verdict = results.every(test => test.decision === 'accept')
        ? 'requires_owner_review'
        : 'reject';
      span.setAttribute('adf.outcome', verdict);
      return this.store.transaction(journal => {
        const current = journal.proposal(proposalId, draft.target);
        journal.baseline(current);
        this.checkEvidence(current);
        return journal.appendReview({
          kind: 'review',
          target: draft.target,
          proposalId,
          results,
          impact,
          verdict,
        });
      });
    });
  }

  /** The caller authenticated the owner for this exact review. Recheck inside the write transaction. */
  publish(reviewId: string, decision: OwnerDecision) {
    return traceOperation('rsi', 'publish', () =>
      this.store.transaction(journal => {
        const review = journal.read(reviewId);
        if (review.kind !== 'review' || review.verdict !== 'requires_owner_review')
          throw new Error('RSI review did not pass');
        const release = journal.head(review.target);
        const approved = approval(decision);
        if (
          release?.kind === 'publish' &&
          release.subject === reviewId &&
          digest(release.decision) === digest(approved)
        )
          return release;
        const draft = journal.proposal(review.proposalId, review.target);
        journal.baseline(draft);
        this.checkEvidence(draft);
        return journal.append<RsiRelease>({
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
      this.store.transaction(journal => {
        const release = journal.read(releaseId);
        const latest = journal.head(release.target);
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
        const active = journal.previous(release) ?? null;
        return journal.append<RsiRelease>({
          kind: 'rollback',
          target: release.target,
          parent: releaseId,
          active,
          revision: release.revision + 1,
          subject: releaseId,
          decision: approved,
        });
      }),
    );
  }

  /** A stable withdrawal requires an explicit acknowledgement of the exact head to block. */
  revoke(releaseId: string, decision: OwnerDecision, blockStable?: string) {
    return traceOperation('rsi', 'revoke', () =>
      this.store.transaction(journal => {
        const release = journal.release(releaseId);
        if (!release.active) throw new Error('Only an approved RSI version can be revoked');
        const approved = approval(decision);
        const prior = journal.revocation(release);
        if (prior) {
          if (
            prior.subject === releaseId &&
            prior.blockedHead === blockStable &&
            digest(prior.decision) === digest(approved)
          )
            return prior;
          throw new Error('Already revoked RSI version');
        }
        const head = journal.head(release.target);
        const blocking = head?.active === release.active ? head.id : undefined;
        if (blockStable !== blocking) throw new Error('Confirm the exact stable release to block');
        return journal.append<RsiRevocation>({
          kind: 'revoke',
          target: release.target,
          subject: releaseId,
          proposal: release.active,
          decision: approved,
          ...(blocking ? { blockedHead: blocking } : {}),
        });
      }),
    );
  }

  /** Bind every role in one read transaction. In-flight resumes use their own manifest and CAS. */
  selectAll(requests: readonly { target: RsiTarget; selector: ReleaseSelector }[]) {
    return traceOperation('rsi', 'resolve', () =>
      this.store.transaction(
        journal =>
          requests.map(({ target, selector }) => {
            const key = targetKey(this.policy.project, target);
            const head = journal.head(key);
            const historic = fields(selector, ['version']) && isDigest(selector.version);
            const release = historic ? journal.release(selector.version, key) : head;
            if (!release || (!historic && selector !== 'stable' && release.id !== selector))
              throw new Error('Unknown or inactive RSI release');
            return {
              releaseId: release.id,
              ...materialize(target.node, journal.activeAssets(release)),
            };
          }),
        'read',
      ),
    );
  }

  select(target: RsiTarget, selector: ReleaseSelector) {
    return this.selectAll([{ target, selector }])[0]!;
  }

  /** A v1 digest must still identify the current stable head. */
  resolve(target: RsiTarget, releaseId: string) {
    if (!isDigest(releaseId)) throw new Error('Unknown or inactive RSI release');
    const { node, texts } = this.select(target, releaseId);
    return { node, texts };
  }

  inspect(id: string) {
    return this.store.transaction(journal => journal.read(id), 'read');
  }

  /** Owner-only. One consistent read across proposals, receipts, decisions and rollbacks. */
  timeline(target: RsiTarget) {
    const key = targetKey(this.policy.project, target);
    return this.store.transaction(journal => {
      const entries = journal.history(key).map(({ id, at }) => ({ ...journal.read(id), at }));
      const decisions = new Map(
        entries.filter(row => row.kind === 'review').map(row => [row.proposalId, row.results]),
      );
      return entries.map(row => {
        if (row.kind !== 'proposal') return row;
        const review = decisions.get(row.id);
        const progress = row.tests.map(({ taskDigest }, index) => {
          const result = review?.[index];
          return {
            taskDigest,
            ...(result
              ? { state: 'reviewed' as const, proof: result.proof }
              : journal.progress(row.id, taskDigest)),
          };
        });
        return { ...row, progress };
      });
    }, 'read');
  }

  /** Newest distinct development trials only. Never derive suggestions from release verdicts. */
  developmentHistory(scope: MemorySelection, limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('Invalid development history limit');
    return this.store.transaction(() => {
      return recent(this.evidence(scope, 'observations'), limit);
    }, 'read');
  }

  history(target: RsiTarget) {
    const key = targetKey(this.policy.project, target);
    return this.store.transaction(journal => journal.history(key), 'read');
  }
}
