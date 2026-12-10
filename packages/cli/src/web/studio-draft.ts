import type { EvolutionProposal } from '@adf/experiment';
import {
  type AssetRef,
  applyEvents,
  canonicalJson,
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
  type ExecStepNode,
  type GraphDef,
  type GraphPathStep,
  initFork,
  type KernelEvent,
  type WorkflowBundle,
} from '@adf/kernel';
import type { EventsResult, InspectRunResult, PreviewResult } from '@adf/protocol';
import { finiteNumber, object, string, strings } from '../templates/validation.js';
import { call, put, type StudioDriver, StudioFault } from './studio-driver.js';
import { futureLocations } from './studio-flow.js';
import { type FutureNode, graphAt, locationKey } from './studio-graph.js';

async function checkpointContext(driver: StudioDriver, runId: string, checkpointId: string) {
  const initial = await call<EventsResult>(driver, 'events', { runId, afterEventSeq: 0, limit: 1 });
  const first = initial.events[0] as KernelEvent | undefined;
  if (first?.kind !== 'RunInitialized') throw new Error('Missing original bundle');
  const state = await call<InspectRunResult>(driver, 'inspect', { runId });
  const checkpoint = Object.hasOwn(state.checkpoints, checkpointId)
    ? state.checkpoints[checkpointId]
    : undefined;
  if (!checkpoint?.resumable) throw new Error('Checkpoint is not resumable');
  const events: KernelEvent[] = [first];
  let cursor = initial.nextCursor;
  while (cursor < checkpoint.sourceEventSeq) {
    const page = await call<EventsResult>(driver, 'events', {
      runId,
      afterEventSeq: cursor,
      limit: Math.min(100, checkpoint.sourceEventSeq - cursor),
    });
    if (page.nextCursor <= cursor) throw new Error('Incomplete checkpoint history');
    events.push(...(page.events as KernelEvent[]));
    cursor = page.nextCursor;
  }
  const bundle = first.bundle;
  // Ask the same pure kernel used by Driver.fork to validate the cut and expose
  // its exact frozen prefixes, including inherited and previous-iteration work.
  const simulation = initFork(
    {
      newRunId: `__studio__:${computeCanonicalDigest([runId, checkpointId])}`,
      sourceEvents: events,
      checkpointId,
      draftBundle: bundle,
      runMode: 'debug',
    },
    { now: '1970-01-01T00:00:00.000Z' },
  );
  if (!simulation.outcome.accepted) throw new StudioFault(simulation.outcome);
  const restored = applyEvents(null, simulation.events);
  const frozen = new Set(
    restored.inheritedFrozenPrefixes.flatMap(prefix =>
      Object.keys(prefix.executedNodes).map(nodeId =>
        locationKey({ graphPath: prefix.graphPath, nodeId }),
      ),
    ),
  );
  // The simulated fork remaps frame/loop IDs and may already advance the loop.
  // Reachability must instead use the original activation at the exact cut.
  const facts = applyEvents(
    null,
    events.filter(event => event.eventSeq <= checkpoint.sourceEventSeq),
  );
  const future = futureLocations(bundle, checkpoint, facts);
  const nodes = future.nodes.filter(
    node => !frozen.has(locationKey(node)) && editableFields(node.node).length,
  );
  const loops = future.loops.filter(loop => loop.node.selection.kind === 'best_evaluated');
  // An inner checkpoint selects its enclosing evaluated loop, not a later unrelated loop.
  const active = loops.filter(loop =>
    checkpoint.frameChain.some(
      frame =>
        canonicalJson(frame.graphPath) ===
        canonicalJson([...loop.graphPath, { nodeId: loop.nodeId, slot: 'loop_body' }]),
    ),
  );
  const selected = active.length === 1 ? active[0] : loops.length === 1 ? loops[0] : undefined;
  return { bundle, checkpoint, facts, future, nodes, selected };
}

function routerRule(node: ExecStepNode): Record<string, unknown> | undefined {
  const rules = node.config.rules;
  if (node.runner.id !== 'builtin:router' || !Array.isArray(rules) || rules.length !== 1)
    return undefined;
  const rule = object(rules[0], 'router rule');
  return typeof rule.value === 'number' && ['gt', 'gte', 'lt', 'lte'].includes(String(rule.op))
    ? rule
    : undefined;
}

function editableFields(node: ExecStepNode): string[] {
  if (['codex', 'agy'].includes(node.runner.id)) return ['prompt', 'memories'];
  return routerRule(node) ? ['routerThreshold'] : [];
}

async function assetText(driver: StudioDriver, ref: AssetRef): Promise<string> {
  const bytes = await driver.blob(ref.digest, 1024 * 1024);
  if (bytes.length > 1024 * 1024) throw new Error('Editable asset exceeds 1 MiB');
  return bytes.toString('utf8');
}

async function nodeForm(driver: StudioDriver, future: FutureNode) {
  const { node, graphId, graphPath, nodeId } = future;
  const rule = routerRule(node);
  const memories: string[] = [];
  for (const ref of (node.config.memories ?? []) as AssetRef[]) {
    memories.push(await assetText(driver, ref));
  }
  const values = rule
    ? { routerThreshold: rule.value }
    : {
        prompt: node.config.promptRef
          ? await assetText(driver, node.config.promptRef as AssetRef)
          : '',
        memories,
      };
  return { key: locationKey(future), graphId, graphPath, nodeId, runner: node.runner.id, values };
}

type Context = Awaited<ReturnType<typeof checkpointContext>>;

async function frozenEvaluation(driver: StudioDriver, context: Context) {
  const selection = context.selected?.node.selection;
  if (selection?.kind !== 'best_evaluated') return null;
  return {
    evalSpecDigest: selection.evalSpecDigest,
    objectiveMetric: selection.objectiveMetric,
    direction: selection.direction,
    manifest: JSON.parse(
      await assetText(driver, { id: 'eval', version: 1, digest: selection.evalSpecDigest }),
    ),
    minImprovement: 0,
    requireBaselineHardGatePass: true,
  };
}

export async function editable(driver: StudioDriver, runId: string, checkpointId: string) {
  const context = await checkpointContext(driver, runId, checkpointId);
  const nodes = [];
  for (const node of context.nodes) nodes.push(await nodeForm(driver, node));
  return {
    checkpoint: context.checkpoint,
    bundleDigest: context.bundle.bundleDigest,
    nodes,
    frozenEvalSpec: await frozenEvaluation(driver, context),
  };
}

async function replacementAsset(
  driver: StudioDriver,
  text: string,
  ref: AssetRef,
): Promise<AssetRef> {
  return { ...ref, digest: await put(driver, Buffer.from(text)) };
}

async function patchNode(
  driver: StudioDriver,
  future: FutureNode,
  raw: unknown,
): Promise<ExecStepNode> {
  const { node, nodeId } = future;
  const edit = object(raw, 'edit', editableFields(node));
  const config = { ...node.config };
  if (Object.hasOwn(edit, 'prompt')) {
    const prompt = string(edit.prompt, 'prompt');
    config.promptRef = await replacementAsset(
      driver,
      prompt,
      (node.config.promptRef as AssetRef | undefined) ?? {
        id: `${nodeId}-prompt`,
        version: 1,
        kind: 'prompt',
        digest: '',
      },
    );
  }
  if (Object.hasOwn(edit, 'memories')) {
    const memories = strings(edit.memories, 'memories');
    const previous = (node.config.memories ?? []) as AssetRef[];
    const replacements: AssetRef[] = [];
    for (const [index, memory] of memories.entries()) {
      replacements.push(
        await replacementAsset(
          driver,
          memory,
          previous[index] ?? {
            id: `${nodeId}-memory-${index + 1}`,
            version: 1,
            kind: 'memory',
            digest: '',
          },
        ),
      );
    }
    config.memories = replacements;
  }
  if (Object.hasOwn(edit, 'routerThreshold')) {
    config.rules = [
      { ...routerRule(node), value: finiteNumber(edit.routerThreshold, 'routerThreshold') },
    ];
  }
  return { ...node, config };
}

function rebuildBundle(
  bundle: WorkflowBundle,
  edits: ReadonlyMap<string, ExecStepNode>,
): WorkflowBundle {
  const graphs: Record<string, GraphDef> = {};
  const originallyReachable = new Set<string>();
  function rebuild(path: readonly GraphPathStep[]): string {
    const original = graphAt(bundle, path);
    originallyReachable.add(computeGraphDigest(original));
    const nodes = Object.fromEntries(
      Object.entries(original.nodes).map(([nodeId, node]) => {
        if (node.kind === 'call')
          return [nodeId, { ...node, graphDigest: rebuild([...path, { nodeId, slot: 'call' }]) }];
        if (node.kind === 'loop')
          return [
            nodeId,
            { ...node, bodyGraphDigest: rebuild([...path, { nodeId, slot: 'loop_body' }]) },
          ];
        return [nodeId, edits.get(locationKey({ graphPath: path, nodeId })) ?? node];
      }),
    );
    const graph = { ...original, nodes };
    const digest = computeGraphDigest(graph);
    graphs[digest] = graph;
    return digest;
  }
  const entry = rebuild([]);
  // The kernel validates every supplied graph, even disconnected ones. Keep
  // their original dependencies too, which may include an old reachable digest.
  function preserveOriginal(digest: string): void {
    if (Object.hasOwn(graphs, digest)) return;
    const graph = bundle.graphs[digest]!;
    graphs[digest] = graph;
    for (const node of Object.values(graph.nodes)) {
      if (node.kind === 'call') preserveOriginal(node.graphDigest);
      if (node.kind === 'loop') preserveOriginal(node.bodyGraphDigest);
    }
  }
  for (const digest of Object.keys(bundle.graphs)) {
    if (!originallyReachable.has(digest)) preserveOriginal(digest);
  }
  const core = { ...bundle, entry, graphs };
  return { ...core, bundleDigest: computeBundleDigest(core) };
}

export async function draft(driver: StudioDriver, runId: string, raw: unknown) {
  const input = object(raw, 'proposal', ['checkpointId', 'edits']);
  const checkpointId = string(input.checkpointId, 'checkpointId');
  const context = await checkpointContext(driver, runId, checkpointId);
  const edits = object(input.edits, 'edits');
  const patches = new Map<string, ExecStepNode>();
  const changed: { nodeId: string; graphPath: readonly GraphPathStep[]; fields: string[] }[] = [];
  for (const [key, edit] of Object.entries(edits)) {
    const future = context.nodes.find(node => locationKey(node) === key);
    if (!future) throw new Error('Node is not editable at this checkpoint');
    const replacement = await patchNode(driver, future, edit);
    if (canonicalJson(replacement) === canonicalJson(future.node)) continue;
    patches.set(key, replacement);
    changed.push({
      nodeId: future.nodeId,
      graphPath: future.graphPath,
      fields: Object.entries({
        prompt: 'promptRef',
        memories: 'memories',
        routerThreshold: 'rules',
      })
        .filter(
          ([, field]) =>
            canonicalJson(future.node.config[field] ?? null) !==
            canonicalJson(replacement.config[field] ?? null),
        )
        .map(([field]) => field)
        .sort(),
    });
  }
  if (!patches.size) throw new Error('No future fields changed');
  const draftBundle = rebuildBundle(context.bundle, patches);
  const identity = computeCanonicalDigest([runId, checkpointId, draftBundle.bundleDigest]);
  const selection = context.selected?.node.selection;
  const proposal: EvolutionProposal | null =
    selection?.kind === 'best_evaluated'
      ? {
          proposalId: `studio-${identity}`,
          baselineBundleDigest: context.bundle.bundleDigest,
          proposedBundleDigest: draftBundle.bundleDigest,
          evalSpecDigest: selection.evalSpecDigest,
          targetChangeSummary: changed
            .map(change => `${locationKey(change)}: ${change.fields.join(', ')}`)
            .sort()
            .join('; '),
          evidenceRunIds: [runId],
        }
      : null;
  return { context, checkpointId, draftBundle, proposal, changed };
}

export function fieldDiff(
  before: unknown,
  after: unknown,
  path = '',
): { path: string; before: unknown; after: unknown }[] {
  if (canonicalJson(before ?? null) === canonicalJson(after ?? null)) return [];
  if (
    before &&
    after &&
    typeof before === 'object' &&
    typeof after === 'object' &&
    Array.isArray(before) === Array.isArray(after)
  ) {
    const left = before as Record<string, unknown>;
    const right = after as Record<string, unknown>;
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap(key =>
      fieldDiff(left[key], right[key], path ? `${path}.${key}` : key),
    );
  }
  return [{ path, before: before ?? null, after: after ?? null }];
}

export async function proposalPreview(driver: StudioDriver, runId: string, input: unknown) {
  const edit = await draft(driver, runId, input);
  const previews = [];
  for (const change of edit.changed) {
    const params = {
      mode: 'draft',
      sourceRunId: runId,
      checkpointId: edit.checkpointId,
      targetNodeId: change.nodeId,
      targetGraphPath: change.graphPath,
    };
    const before = await call<PreviewResult>(driver, 'preview', {
      ...params,
      draftBundle: edit.context.bundle,
    });
    const after = await call<PreviewResult>(driver, 'preview', {
      ...params,
      draftBundle: edit.draftBundle,
    });
    const diff =
      'envelope' in before && 'envelope' in after ? fieldDiff(before.envelope, after.envelope) : [];
    previews.push({ ...change, before, after, diff });
  }
  return {
    proposal: edit.proposal,
    changes: edit.changed,
    previews,
    bundleDigest: edit.draftBundle.bundleDigest,
  };
}

export type DraftEdit = Awaited<ReturnType<typeof draft>>;
