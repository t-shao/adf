import type { AssetRef } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { MemoryHost, type RsiProposal } from '@adf/runtime/host';
import type { RunCatalog } from '../analysis/catalog.js';
import type { Workspace } from '../workspace.js';
import type { AssetDetails, Releases } from './model.js';
import { feedbackSource, ReportLinks, resolveScope, type Source } from './sources.js';
import {
  journal,
  preview,
  type RsiReader,
  registered,
  selection,
  type Validations,
} from './validation.js';

type Log = ReturnType<typeof journal>;
type Draft = Extract<Log[number], { kind: 'proposal' }>;

function revision(log: Log, id: string | null) {
  const row = log.find(entry => entry.id === id);
  if (row?.kind === 'publish' || row?.kind === 'rollback') return row;
}

function draft(log: Log, id?: string | null) {
  const row = log.find(entry => entry.id === id);
  if (row?.kind === 'proposal') return row;
}

function summary(log: Log, proposal: Draft, rsi: RsiReader, source: Source, head?: string) {
  const review = log.find(row => row.kind === 'review' && row.proposalId === proposal.id);
  const published = log.some(row => row.kind === 'publish' && row.active === proposal.id);
  let stale = proposal.parent !== (head ?? null);
  if (!stale && review?.kind === 'review' && review.verdict === 'requires_owner_review') {
    try {
      rsi.variants(source.target, proposal.id);
    } catch {
      stale = true;
    }
  }
  const test = proposal.tests[0]!;
  const common = {
    id: proposal.id,
    at: proposal.at,
    summary: test.proposal.targetChangeSummary,
    basis: proposal.basis,
    documents: proposal.documentIds.length,
    kind: test.plan.changeScope,
    tests: proposal.tests.length,
    published,
    stale,
  };
  if (review?.kind !== 'review') {
    const received = proposal.progress.filter(record => record.state === 'received').length;
    const claimed = proposal.progress.filter(record => record.state === 'claimed').length;
    return { ...common, progress: { received, claimed }, review: undefined };
  }
  const passed = review.results.filter(result => result.decision === 'accept').length;
  return {
    ...common,
    review: {
      id: review.id,
      passed,
      impact: review.impact,
      joint: 'kind' in test.plan.gate,
      accepted: review.verdict === 'requires_owner_review',
      reasons: [...new Set(review.results.map(result => result.reason))],
    },
  };
}

/** Small read model. Detailed text and provenance are loaded only on request. */
export function releases(rsi: RsiReader, source: Source, validations: Validations): Releases {
  const log = journal(rsi, source);
  const versions = log.flatMap(row => {
    if (row.kind !== 'publish' && row.kind !== 'rollback') return [];
    const proposal = draft(log, row.active);
    const revoke = proposal
      ? log.find(item => item.kind === 'revoke' && item.proposal === proposal.id)
      : undefined;
    return [
      {
        id: row.id,
        kind: row.kind,
        revision: row.revision,
        at: row.at,
        proposal: row.active,
        reason: row.decision.reason,
        summary: proposal?.tests[0]?.proposal.targetChangeSummary,
        revoked:
          revoke?.kind === 'revoke' ? { at: revoke.at, reason: revoke.decision.reason } : undefined,
      },
    ];
  });
  const head = versions[0];
  const proposals = log.filter(row => row.kind === 'proposal');
  const candidates = registered(validations.plans, source)
    .map(plan => {
      const description = { summary: plan.summary, basis: plan.basis, kind: plan.change.kind };
      const result = preview(rsi, source, plan);
      if (!result.eligible && result.reason === 'unchanged') return undefined;
      if (!result.eligible) return { ...description, reason: result.reason };
      const started = proposals.find(row => row.planId === result.id);
      if (started && log.some(row => row.kind === 'review' && row.proposalId === started.id))
        return undefined;
      return {
        ...description,
        id: result.id,
        running: validations.running(result.id),
        documents: result.documentIds.length,
        resume: Boolean(started),
      };
    })
    .filter(candidate => candidate !== undefined);
  return {
    versions,
    candidates,
    proposals: proposals.map(row => summary(log, row, rsi, source, head?.id)),
  };
}

function difference(source: Source, log: Log, proposal: Pick<RsiProposal, 'parent' | 'assets'>) {
  const previous = draft(log, revision(log, proposal.parent)?.active)?.assets ?? [];
  const changes = proposal.assets.filter(
    asset => !previous.some(item => item.id === asset.id && item.digest === asset.digest),
  );
  if (changes.length !== 1) throw new RpcFault('stale_conflict');
  const asset = changes[0]!;
  const prior = previous.find(item => item.id === asset.id);
  const config = source.target.node.config;
  const ref =
    asset.kind === 'prompt'
      ? (config.promptRef as AssetRef)
      : (config.skills as AssetRef[] | undefined)?.find(skill => skill.id === asset.id);
  const blob = ref ? source.assets.blobs.get(ref.digest) : undefined;
  if (ref && !prior && !blob) throw new RpcFault('stale_conflict');
  const before = prior?.text ?? (blob ? Buffer.from(blob.bytes).toString('utf8') : '');
  return { before, after: asset.text, kind: asset.kind, asset: asset.id };
}

export async function readChange(
  workspace: Workspace,
  validations: Validations,
  catalog: RunCatalog,
  query: Record<string, unknown>,
): Promise<AssetDetails> {
  const { scope, id } = query;
  if (Object.keys(query).length !== 2 || typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))
    throw new RpcFault('invalid_params');
  const source = resolveScope(workspace, scope);
  const { origins } = await catalog.memoryIndex(source);
  const project = MemoryHost.view(source.owner);
  try {
    const log = journal(project.rsi, source);
    const selected = draft(log, id) ?? selection(project.rsi, source, validations.plans, id);
    const links = new ReportLinks(origins);
    const evidence = selected.documentIds.slice(0, 100).map(documentId => {
      const { document, retired } = project.inspect(documentId);
      const origin = feedbackSource(project, source.scope, document);
      return links.add(origin.source, {
        summary: document.summary,
        retired: Boolean(retired),
        kind: document.kind,
      });
    });
    await links.resolve(catalog);
    const roster = 'tests' in selected ? selected.tests.map(test => test.plan) : selected.roster;
    const review = log.find(row => row.kind === 'review' && row.proposalId === id);
    const labels = workspace.currentProfiles().get(source.scope.profile)?.task?.labels;
    const gates = roster.map(({ gate }) => {
      if ('kind' in gate) {
        const rule = registered(validations.plans, source).find(
          plan =>
            plan.rule && project.rsi.registerRule(source.target, plan.rule).rule === gate.rule,
        )?.rule;
        return { rule: rule?.id ?? null };
      }
      if (!('objectiveMetric' in gate)) throw new RpcFault('stale_conflict');
      return {
        metric: labels?.[gate.objectiveMetric]?.label ?? gate.objectiveMetric,
        unit: labels?.[gate.objectiveMetric]?.unit,
        limits: gate.limits?.map(limit => ({
          ...limit,
          metric: labels?.[limit.metric]?.label ?? limit.metric,
          unit: labels?.[limit.metric]?.unit,
        })),
        direction: gate.direction,
        minImprovement: gate.minImprovement,
      };
    });
    const claim = selected.hypothesis;
    const hypothesis = claim && {
      mechanism: claim.mechanism,
      prediction: claim.prediction,
      guard: claim.guard,
      asset: claim.asset,
      ...(claim.coordination && { coordination: claim.coordination }),
    };
    return {
      ...difference(source, log, selected),
      ...(hypothesis && { hypothesis, editBytes: selected.editBytes! }),
      ...(review?.kind === 'review' && review.impact ? { impact: review.impact } : {}),
      evidence,
      total: selected.documentIds.length,
      gates,
    };
  } finally {
    project.close();
  }
}
