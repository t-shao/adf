import { realpathSync } from 'node:fs';
import {
  type Attempt,
  applyEvents,
  canonicalJson,
  computeCanonicalDigest,
  type KernelEvent,
  type RunFactsProjection,
} from '@adf/kernel';
import type { EventsResult, PreviewResult } from '@adf/protocol';
import type { DraftEdit } from './studio-draft.js';
import { call, type StudioDriver } from './studio-driver.js';
import { CheckpointFlow } from './studio-flow.js';
import { allExecNodes, type FutureNode, type Location, locationKey } from './studio-graph.js';

interface HistoricalAttempt extends Location {
  readonly attempt: Attempt;
}

function historicalLocation(facts: RunFactsProjection, attempt: Attempt): HistoricalAttempt {
  const frame = facts.frames[attempt.frameInstanceId];
  const node = frame && facts.bundle.graphs[frame.graphDigest]?.nodes[attempt.nodeId];
  if (
    !frame ||
    node?.kind !== 'exec' ||
    canonicalJson(node.runner) !== canonicalJson(attempt.runner)
  ) {
    throw new Error(`Inconsistent historical attempt: ${attempt.id}`);
  }
  return { graphPath: frame.graphPath, nodeId: attempt.nodeId, attempt };
}

async function ancestorFacts(driver: StudioDriver, runId: string): Promise<RunFactsProjection> {
  const events: KernelEvent[] = [];
  let cursor = 0;
  for (;;) {
    const page = await call<EventsResult>(driver, 'events', {
      runId,
      afterEventSeq: cursor,
      limit: 100,
    });
    events.push(...(page.events as KernelEvent[]));
    if (!page.hasMore) return applyEvents(null, events);
    if (page.nextCursor <= cursor) throw new Error('Incomplete ancestor history');
    cursor = page.nextCursor;
  }
}

async function historicalAttempts(driver: StudioDriver, facts: RunFactsProjection) {
  const history = Object.values(facts.attempts).map(attempt => historicalLocation(facts, attempt));
  const inherited = Object.entries(facts.inheritedAttemptAttributions ?? {});
  if (!inherited.length) return history;
  const origin = facts.baseline.forkOrigin;
  const ancestorIds = new Set([
    ...(origin ? [origin.sourceRunId] : []),
    ...(origin?.ancestorRunIds ?? []),
  ]);
  // Ancestors may have advanced since the fork. Only the IDs inherited at
  // this checkpoint are eligible, regardless of their current graph digests.
  const remaining = new Map(inherited);
  for (const runId of ancestorIds) {
    const ownerFacts = await ancestorFacts(driver, runId);
    for (const [attemptId, attribution] of remaining) {
      const attempt = ownerFacts.attempts[attemptId];
      if (!attempt) continue;
      const envelope = 'compiledContext' in attempt ? attempt.compiledContext : undefined;
      if (
        attempt.id !== attemptId ||
        attempt.runId !== ownerFacts.runId ||
        canonicalJson(attempt.runner) !== canonicalJson(attribution.runner) ||
        (attribution.envelopeDigest !== undefined &&
          envelope?.envelopeDigest !== attribution.envelopeDigest)
      ) {
        throw new Error(`Inconsistent inherited attempt attribution: ${attemptId}`);
      }
      history.push(historicalLocation(ownerFacts, attempt));
      remaining.delete(attemptId);
    }
    if (!remaining.size) break;
  }
  if (remaining.size) {
    throw new Error(`Missing inherited attempt history: ${[...remaining.keys()].join(', ')}`);
  }
  return history;
}

async function resolveGeneratorCandidatePolicy(
  driver: StudioDriver,
  runId: string,
  edit: DraftEdit,
  generator: FutureNode,
  history: readonly HistoricalAttempt[],
  allowReadRoots: readonly string[],
  policySynced: boolean,
): Promise<string> {
  const baseDigest = computeCanonicalDigest({ trustedExecution: true });
  const { graphPath, nodeId, node } = generator;
  const compiledPolicies = new Set<string>();
  for (const entry of history) {
    const { attempt } = entry;
    if (
      locationKey(entry) === locationKey(generator) &&
      attempt.runner.id === node.runner.id &&
      'compiledContext' in attempt &&
      attempt.compiledContext
    ) {
      compiledPolicies.add(computeCanonicalDigest(attempt.compiledContext.toolPermissions ?? {}));
    }
  }
  if (compiledPolicies.size > 1) {
    throw new Error('Ambiguous generator permission policies across historical attempts');
  }
  if (compiledPolicies.size === 1) return [...compiledPolicies][0]!;
  const before = await call<PreviewResult>(driver, 'preview', {
    mode: 'draft',
    sourceRunId: runId,
    checkpointId: edit.checkpointId,
    draftBundle: edit.context.bundle,
    targetNodeId: nodeId,
    targetGraphPath: graphPath,
  });
  if (
    'status' in before &&
    before.status === 'compiled' &&
    before.envelope.plugin.id === node.runner.id &&
    canonicalJson(before.envelope.payload?.config ?? null) === canonicalJson(node.config)
  ) {
    return computeCanonicalDigest(before.envelope.toolPermissions ?? {});
  }
  if (node.runner.id === 'codex') {
    // Prospective experiment branches are Debug even when the source Run was Production.
    if (!policySynced) {
      throw new Error(
        'Cannot freeze experiment for pending Codex node while attached without synchronized host policy',
      );
    }
    return computeCanonicalDigest({
      trustedExecution: true,
      codex: {
        sandbox: node.config.sandbox ?? 'workspace-write',
        isolation: driver.agentIsolationEvidence(),
      },
    });
  }
  if (node.runner.id !== 'agy') return baseDigest;
  if (!policySynced) {
    throw new Error(
      'Cannot freeze experiment for pending AGY node while attached without synchronized host policy',
    );
  }
  return computeCanonicalDigest({
    trustedExecution: true,
    agy: {
      isolation: driver.agentIsolationEvidence(),
      sandbox: node.config.sandbox ?? true,
      addDirectories: false,
      slashCommands: false,
      readRoots: allowReadRoots.map(root => realpathSync(root)).sort(),
    },
  });
}

export async function generatorPolicyDigest(
  driver: StudioDriver,
  runId: string,
  edit: DraftEdit,
  allowReadRoots: readonly string[],
  policySynced: boolean,
) {
  const loop = edit.context.selected!;
  const loopNodes = allExecNodes(edit.context.bundle, [
    ...loop.graphPath,
    { nodeId: loop.nodeId, slot: 'loop_body' },
  ]);
  const allNodes = allExecNodes(edit.context.bundle);
  const nodeByKey = new Map(allNodes.map(entry => [locationKey(entry), entry]));
  const baseDigest = computeCanonicalDigest({ trustedExecution: true });
  const futureKeys = new Set(edit.context.future.nodes.map(locationKey));
  const history = await historicalAttempts(driver, edit.context.facts);
  const executedKeys = new Set(history.map(locationKey));
  const historyOwners = new Map(history.map(entry => [entry.attempt.id, locationKey(entry)]));
  const flow = new CheckpointFlow(edit.context.bundle, edit.context.facts, historyOwners);
  flow.analyze(edit.context.checkpoint);
  const candidateOwners = new Set(flow.candidates.get(locationKey(loop)) ?? []);
  for (const entry of loopNodes) {
    const key = locationKey(entry);
    if (
      ['agy', 'codex'].includes(entry.node.runner.id) &&
      (futureKeys.has(key) || executedKeys.has(key))
    ) {
      candidateOwners.add(key);
    }
  }
  const candidates = [...candidateOwners].flatMap(key => {
    const entry = nodeByKey.get(key);
    return entry ? [entry] : [];
  });
  if (!candidates.length) return baseDigest;
  const policies = new Set<string>();
  for (const candidate of candidates) {
    policies.add(
      await resolveGeneratorCandidatePolicy(
        driver,
        runId,
        edit,
        candidate,
        history,
        allowReadRoots,
        policySynced,
      ),
    );
  }
  if (policies.size > 1) {
    throw new Error('Ambiguous generator permission policies across candidate loop branches');
  }
  return [...policies][0]!;
}
