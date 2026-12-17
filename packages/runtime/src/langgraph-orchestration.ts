import {
  type AdvanceMeta,
  type ArtifactRef,
  applyEvents,
  type CallFrame,
  canonicalJson,
  type EdgeTarget,
  type KernelEvent,
  type LoopNode,
  projectLoopScore,
  type RunFactsProjection,
  resolveGraphOutputs,
  type Signal,
  type WorkflowBundle,
} from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';

import { evaluatorReportMatches } from './evaluator-provenance.js';

interface CompletedNode {
  readonly nodeId: string;
  readonly outcome: string;
}
interface Selection {
  readonly target: EdgeTarget;
  readonly edgeId?: string;
}
const Route = Annotation.Root({
  completed: Annotation<readonly CompletedNode[]>(),
  cursor: Annotation<number>(),
  selection: Annotation<Selection>(),
  route: Annotation<string>(),
});

function unsupported(message: string): never {
  throw new RpcFault('validation_failed', message, {
    kernelCode: 'unsupported_langgraph_orchestration',
  });
}

export function requireSafeTracing(): void {
  // This graph receives internal node IDs and outcomes. Never make a network
  // exporter implicit when the host opted into a local migration.
  for (const key of [
    'LANGSMITH_TRACING',
    'LANGSMITH_TRACING_V2',
    'LANGCHAIN_TRACING',
    'LANGCHAIN_TRACING_V2',
  ]) {
    if (process.env[key] !== undefined && !['false', '0'].includes(process.env[key]!)) {
      throw new RpcFault('validation_failed', `Disable ${key} for local LangGraph orchestration`);
    }
  }
}

function selectGraph(bundle: WorkflowBundle, graphDigest: string) {
  requireSafeTracing();
  const workflow = bundle.graphs[graphDigest];
  if (
    !workflow ||
    Object.values(workflow.nodes).some(
      node =>
        node.kind !== 'exec' &&
        node.kind !== 'gate' &&
        node.kind !== 'call' &&
        node.kind !== 'loop',
    )
  ) {
    unsupported('LangGraph v1 received an unsupported node');
  }
  const maxNodes = Object.keys(workflow.nodes).length;
  if (maxNodes > 128) unsupported('LangGraph v1 supports up to 128 nodes');
  const nodes = new Map(
    Object.keys(workflow.nodes).map((nodeId, index) => [nodeId, `step_${index}`]),
  );
  const graph = new StateGraph(Route);
  const withNodes = graph.addNode(
    [...nodes].map(([nodeId, name]) => {
      const edges = new Map(
        workflow.edges
          .filter(edge => edge.from === nodeId)
          .map((edge, index) => [edge.outcome, { edge, label: `edge_${index}` }]),
      );
      return [
        name,
        (state: typeof Route.State) => {
          const completion = state.completed[state.cursor];
          if (!completion) {
            return {
              selection: { ...state.selection, target: { kind: 'node' as const, nodeId } },
              route: 'paused',
            };
          }
          const next = edges.get(completion.outcome);
          if (completion.nodeId !== nodeId || !next) {
            throw new Error(
              'Committed ADF history is not valid for the persisted LangGraph bundle',
            );
          }
          return {
            cursor: state.cursor + 1,
            route: next.label,
            selection: { edgeId: next.edge.id, target: next.edge.to },
          };
        },
      ] as [string, (state: typeof Route.State) => Partial<typeof Route.State>];
    }),
  );
  withNodes.addEdge(START, nodes.get(workflow.entryNodeId)!);
  for (const [nodeId, name] of nodes) {
    const targets: Record<string, string> = { paused: END };
    for (const [index, edge] of workflow.edges.filter(edge => edge.from === nodeId).entries()) {
      targets[`edge_${index}`] = edge.to.kind === 'node' ? nodes.get(edge.to.nodeId)! : END;
    }
    withNodes.addConditionalEdges(name, state => state.route, targets);
  }
  return {
    graph: withNodes.compile(),
    recursionLimit: maxNodes + 5,
    entry: workflow.entryNodeId,
  };
}

/**
 * LangGraph owns topology, but does no I/O. Its checkpoint is the already
 * atomic ADF SQLite event history, replayed here as outcomes (not runners).
 * No second scheduler or separately durable state is created.
 */
async function select(
  bundle: WorkflowBundle,
  completed: readonly CompletedNode[],
  graphDigest = bundle.entry,
): Promise<Selection> {
  const { graph, recursionLimit, entry } = selectGraph(bundle, graphDigest);
  const state = await graph.invoke(
    { completed, cursor: 0, selection: { target: { kind: 'node', nodeId: entry } } },
    { recursionLimit },
  );
  if (state.cursor !== completed.length)
    throw new Error('LangGraph did not consume all committed ADF outcomes');
  return state.selection;
}

function isStaticCallBundle(bundle: WorkflowBundle): boolean {
  return Object.values(bundle.graphs[bundle.entry]?.nodes ?? {}).some(node => node.kind === 'call');
}

export function isAttributedLoop(bundle: WorkflowBundle): boolean {
  return Object.values(bundle.graphs).some(graph =>
    Object.values(graph.nodes).some(
      node => node.kind === 'exec' && node.runner.id === 'shell-evaluator',
    ),
  );
}

function validateAttributedShape(
  body: NonNullable<WorkflowBundle['graphs'][string]>,
  loop: LoopNode,
) {
  const selection = loop.selection;
  if (selection.kind !== 'best_evaluated')
    unsupported('Attributed Loop requires best-evaluated selection');
  const steps = Object.entries(body.nodes);
  const [generator] = steps.filter(
    ([, node]) => node.kind === 'exec' && node.runner.id === 'shell-exec',
  );
  const [evaluator] = steps.filter(
    ([, node]) => node.kind === 'exec' && node.runner.id === 'shell-evaluator',
  );
  if (
    !generator ||
    !evaluator ||
    generator[1].kind !== 'exec' ||
    evaluator[1].kind !== 'exec' ||
    generator[1].runner.version !== 1 ||
    evaluator[1].runner.version !== 1 ||
    Object.keys(generator[1].outputs).join() !== selection.candidateBodyPort ||
    Object.keys(evaluator[1].outputs).join() !== selection.reportBodyPort ||
    evaluator[1].config.evalSpecDigest !== selection.evalSpecDigest ||
    Object.keys(evaluator[1].inputs).length !== 1 ||
    body.edges.some(
      edge =>
        edge.from === generator[0] && (edge.to.kind !== 'node' || edge.to.nodeId !== evaluator[0]),
    ) ||
    body.edges.some(edge => edge.from === evaluator[0] && edge.to.kind !== 'graph_outcome') ||
    body.edges.some(edge => edge.from !== evaluator[0] && edge.to.kind === 'graph_outcome') ||
    steps.some(
      ([id, node]) =>
        id !== generator[0] &&
        id !== evaluator[0] &&
        (node.kind !== 'exec' ||
          node.runner.id !== 'builtin:router' ||
          node.runner.version !== 1 ||
          Object.keys(node.outputs).length !== 0),
    ) ||
    Object.values(body.outcomes).some(
      exit => !exit.outputs[selection.candidateBodyPort] || !exit.outputs[selection.reportBodyPort],
    )
  )
    unsupported(
      'Attributed scoring requires the fixed generator to evaluator shape and exact pinned EvalSpec',
    );
}

function scoringLoop(bundle: WorkflowBundle): LoopNode | undefined {
  const root = Object.values(bundle.graphs[bundle.entry]?.nodes ?? {});
  const loops = root.filter(node => node.kind === 'loop');
  if (!loops.length) {
    if (
      Object.values(bundle.graphs).some(graph =>
        Object.values(graph.nodes).some(node => node.kind === 'loop'),
      )
    )
      unsupported('Nested LangGraph Loop is not migrated');
    return undefined;
  }
  const node = loops[0]!;
  const body = bundle.graphs[node.bodyGraphDigest];
  const selection = node.selection;
  if (
    loops.length !== 1 ||
    Object.keys(bundle.graphs).length !== 2 ||
    root.some(candidate => candidate.kind === 'call') ||
    selection.kind !== 'best_evaluated' ||
    selection.baselineCandidateParentPort !== undefined ||
    selection.baselineReportParentPort !== undefined ||
    selection.injectIncumbentCandidatePort !== undefined ||
    selection.injectIncumbentReportPort !== undefined ||
    Object.keys(node.carry).length !== 0 ||
    node.budget.maxIterations > 16 ||
    !body ||
    (!isAttributedLoop(bundle) &&
      Object.values(body.nodes).some(child =>
        child.kind === 'exec'
          ? child.runner.id !== 'builtin:router' ||
            child.runner.version !== 1 ||
            Object.keys(child.outputs).length > 0
          : child.kind !== 'gate' ||
            Object.keys(child.inputs).length > 0 ||
            child.rejectFeedbackOutput !== undefined,
      ))
  )
    unsupported(
      'LangGraph Loop requires one bounded best-evaluated root with frozen scoring artifacts and stock router/gate body',
    );
  if (isAttributedLoop(bundle)) {
    validateAttributedShape(body, node);
    return node;
  }
  for (const port of [selection.candidateBodyPort, selection.reportBodyPort]) {
    if (
      !body.inputs[port] ||
      body.inputs[port]!.required === false ||
      Object.values(body.outcomes).some(exit => !exit.outputs[port])
    ) {
      unsupported(
        'LangGraph Loop scoring artifacts must be frozen body inputs and preserved at every exit',
      );
    }
  }
  return node;
}

export function validateFrozenLoopEvidence(
  bundle: WorkflowBundle,
  artifacts: Readonly<Record<string, ArtifactRef>>,
): void {
  const loop = scoringLoop(bundle);
  if (loop?.selection.kind !== 'best_evaluated' || isAttributedLoop(bundle)) return;
  const selection = loop.selection;
  const candidate = artifacts[loop.inputMap[selection.candidateBodyPort] ?? ''];
  const report = artifacts[loop.inputMap[selection.reportBodyPort] ?? ''];
  const evaluation = report?.evalReport;
  if (
    !candidate ||
    report?.kind !== 'eval-report' ||
    !evaluation ||
    candidate.producerAttemptId !== null ||
    report.producerAttemptId !== null ||
    evaluation.evalSpecDigest !== selection.evalSpecDigest ||
    evaluation.candidatePointer.id !== candidate.id ||
    evaluation.candidatePointer.version !== candidate.version ||
    evaluation.candidatePointer.digest !== candidate.digest
  ) {
    unsupported('LangGraph Loop requires a frozen input candidate and a matching immutable report');
  }
}

type LoopWitness = NonNullable<AdvanceMeta['orchestrationLoop']>;
const LoopRoute = Annotation.Root({
  threshold: Annotation<boolean>(),
  stop: Annotation<boolean>(),
  budget: Annotation<boolean>(),
  action: Annotation<LoopWitness['action']>(),
});
const loopGraph = new StateGraph(LoopRoute)
  .addNode('decide', () => ({}))
  .addNode('threshold_met', () => ({ action: 'target_met' as const }))
  .addNode('explicit_stop', () => ({ action: 'early_stop' as const }))
  .addNode('exhausted', () => ({ action: 'budget_exhausted' as const }))
  .addNode('repeat', () => ({ action: 'continue' as const }))
  .addEdge(START, 'decide')
  .addConditionalEdges(
    'decide',
    state =>
      state.threshold
        ? 'threshold_met'
        : state.stop
          ? 'explicit_stop'
          : state.budget
            ? 'exhausted'
            : 'repeat',
    ['threshold_met', 'explicit_stop', 'exhausted', 'repeat'],
  )
  .addEdge('threshold_met', END)
  .addEdge('explicit_stop', END)
  .addEdge('exhausted', END)
  .addEdge('repeat', END)
  .compile();

async function selectLoop(
  facts: RunFactsProjection,
  node: LoopNode,
  frame: CallFrame,
  outcome: string,
  signal: Signal,
): Promise<LoopWitness> {
  const loop = frame.loopActivationId && facts.loopActivations[frame.loopActivationId];
  const selection = node.selection;
  if (!loop || frame.iteration === undefined || selection.kind !== 'best_evaluated')
    throw new Error('Invalid persisted Loop frame');
  let outputs = frame.inputBindings;
  if (isAttributedLoop(facts.bundle)) {
    if (signal.kind !== 'AttemptReported' || signal.state !== 'succeeded') {
      throw new Error('Attributed Loop requires the actual evaluator success report');
    }
    const evaluator = facts.attempts[signal.attemptId];
    if (
      evaluator?.status !== 'running' ||
      evaluator.frameInstanceId !== frame.frameInstanceId ||
      evaluator.runner.id !== 'shell-evaluator' ||
      evaluator.runner.version !== 1
    ) {
      throw new Error('Attributed Loop report did not come from its live evaluator Attempt');
    }
    const projected = resolveGraphOutputs(facts, frame.frameInstanceId, outcome, signal.outputs);
    if (!projected.ok) throw new Error(projected.message);
    outputs = projected.outputs;
    const candidate = outputs[selection.candidateBodyPort];
    const report = outputs[selection.reportBodyPort];
    const generator = candidate?.producerAttemptId && facts.attempts[candidate.producerAttemptId];
    const eq = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
    if (
      !candidate ||
      !report?.evalReport ||
      !evaluatorReportMatches(evaluator, signal.outputs, candidate, report) ||
      !generator ||
      generator.status !== 'succeeded' ||
      generator.runner.id !== 'shell-exec' ||
      generator.frameInstanceId !== frame.frameInstanceId ||
      !Object.values(generator.outputs).some(value => eq(value, candidate)) ||
      report.evalReport.evalSpecDigest !== selection.evalSpecDigest ||
      report.evalReport.generatorEnvelopeDigest !== generator.compiledContext.envelopeDigest
    )
      throw new Error('Attributed Loop candidate, report, or evaluator lineage mismatch');
  }
  const candidate = outputs[selection.candidateBodyPort];
  const report = outputs[selection.reportBodyPort];
  if (!candidate || !report?.evalReport) throw new Error('Missing Loop evidence');
  const projection = projectLoopScore(selection, loop, report.evalReport);
  const score = projection.incumbentScore;
  const target = selection.targetThreshold;
  const result = await loopGraph.invoke({
    threshold:
      report.evalReport.hardGatePassed &&
      score !== undefined &&
      target !== undefined &&
      (selection.direction === 'maximize' ? score >= target : score <= target),
    stop: node.stopOutcomes.includes(outcome),
    budget: loop.startedIterations >= loop.maxIterations,
  });
  return {
    frameInstanceId: frame.frameInstanceId,
    loopActivationId: loop.loopActivationId,
    iteration: frame.iteration,
    candidateDigest: candidate.digest,
    reportDigest: report.digest,
    nextIncumbentIndex: projection.nextIncumbentIndex,
    action: result.action,
  };
}

export async function langGraphEntries(
  bundle: WorkflowBundle,
): Promise<Readonly<Record<string, string>>> {
  const loop = scoringLoop(bundle);
  const digests = isStaticCallBundle(bundle) || loop ? Object.keys(bundle.graphs) : [bundle.entry];
  if (digests.length > 16) unsupported('LangGraph v1 static Call supports at most 16 graphs');
  const entries = await Promise.all(
    digests.map(async digest => {
      const selected = await select(bundle, [], digest);
      if (selected.target.kind !== 'node')
        throw new Error('LangGraph did not select a graph entry');
      return [digest, selected.target.nodeId] as const;
    }),
  );
  return Object.fromEntries(entries);
}

export async function langGraphEntry(bundle: WorkflowBundle): Promise<string> {
  return (await langGraphEntries(bundle))[bundle.entry]!;
}

export async function langGraphAdvance(
  facts: RunFactsProjection,
  signal: Signal,
): Promise<Omit<AdvanceMeta, 'now'>> {
  const call = isStaticCallBundle(facts.bundle);
  const loop = scoringLoop(facts.bundle);
  const orchestrationEntries = call || loop ? await langGraphEntries(facts.bundle) : undefined;
  let orchestrationLoop: LoopWitness | undefined;
  const routes: NonNullable<AdvanceMeta['orchestrationRoutes']>[number][] = [];
  const meta = (): Omit<AdvanceMeta, 'now'> =>
    orchestrationEntries
      ? {
          orchestrationEntries,
          orchestrationRoutes: routes,
          ...(orchestrationLoop ? { orchestrationLoop } : {}),
        }
      : routes[0]
        ? { orchestrationEdgeId: routes[0].edgeId }
        : {};
  if (facts.status !== 'running') return meta();

  let activationId: string | undefined;
  let outcome: string;
  if (signal.kind === 'AttemptReported' && signal.state === 'succeeded') {
    const attempt = facts.attempts[signal.attemptId];
    if (
      attempt?.status !== 'running' ||
      facts.activations[attempt.activationId]?.currentAttemptId !== signal.attemptId
    )
      return meta();
    activationId = attempt.activationId;
    outcome = signal.outcome;
  } else if (signal.kind === 'DecisionRecorded') {
    activationId = Object.values(facts.activations).find(
      activation =>
        activation.gate?.status === 'open' &&
        activation.gate.gateInstanceId === signal.gateInstanceId,
    )?.activationId;
    outcome = signal.outcome;
  } else {
    return meta();
  }

  while (activationId !== undefined) {
    const active = facts.activations[activationId]!;
    const frame = facts.frames[active.frameInstanceId]!;
    if (frame.status !== 'active' || frame.currentActivationId !== active.activationId)
      return meta();
    const workflow = facts.bundle.graphs[frame.graphDigest]!;
    if (!workflow.edges.some(edge => edge.from === active.nodeId && edge.outcome === outcome))
      return meta();
    const history = frame.completedNodeOrder.map(id => {
      const step = facts.activations[id]!;
      if (!step.outcome) throw new Error('Completed ADF activation missing routing outcome');
      return { nodeId: step.nodeId, outcome: step.outcome };
    });
    const decision = await select(
      facts.bundle,
      [...history, { nodeId: active.nodeId, outcome }],
      frame.graphDigest,
    );
    if (!decision.edgeId) throw new Error('LangGraph did not select an edge');
    routes.push({
      frameInstanceId: frame.frameInstanceId,
      activationId: active.activationId,
      edgeId: decision.edgeId,
    });
    if (decision.target.kind === 'node' || frame.parentActivationId === null) break;
    const parent = facts.activations[frame.parentActivationId]!;
    if (parent.nodeKind === 'loop' && loop) {
      orchestrationLoop = await selectLoop(facts, loop, frame, decision.target.outcome, signal);
      if (orchestrationLoop.action === 'continue') break;
      activationId = parent.activationId;
      outcome =
        orchestrationLoop.action === 'target_met'
          ? 'target_met'
          : orchestrationLoop.nextIncumbentIndex === null
            ? 'no_valid_candidate'
            : 'completed_with_incumbent';
      continue;
    }
    if (
      !call ||
      parent.nodeKind !== 'call' ||
      parent.childFrameInstanceId !== frame.frameInstanceId
    )
      throw new Error('Unsupported LangGraph child continuation');
    activationId = parent.activationId;
    outcome = decision.target.outcome;
  }
  return meta();
}

export async function langGraphEdge(
  facts: RunFactsProjection,
  signal: Signal,
): Promise<string | undefined> {
  return (await langGraphAdvance(facts, signal)).orchestrationEdgeId;
}

export async function langGraphFlatForkWitness(
  sourceEvents: readonly KernelEvent[],
  checkpointId: string,
  draftBundle: WorkflowBundle,
): Promise<NonNullable<AdvanceMeta['orchestrationFork']>> {
  const fail = (message: string): never => {
    throw new RpcFault('fork_rejected', message);
  };
  const scoredLoop = sourceEvents[0]?.kind === 'RunInitializedLangGraphAttributedLoopV1';
  if (sourceEvents[0]?.kind !== 'RunInitializedLangGraphV1' && !scoredLoop)
    fail('Only an original migrated flat Run can source this historical fork');
  const checkpoint = sourceEvents.find(
    (event): event is Extract<KernelEvent, { kind: 'CheckpointRecorded' }> =>
      event.kind === 'CheckpointRecorded' && event.checkpoint.checkpointId === checkpointId,
  )?.checkpoint;
  if (!checkpoint?.resumable || checkpoint.nextTarget.kind !== 'node')
    return fail('Historical fork requires a resumable flat checkpoint');
  const source = applyEvents(null, sourceEvents.slice(0, checkpoint.sourceEventSeq));
  const flat = (bundle: WorkflowBundle): boolean =>
    Object.keys(bundle.graphs).length === 1 &&
    Object.values(bundle.graphs[bundle.entry]!.nodes).every(
      node => node.kind === 'exec' || node.kind === 'gate',
    );
  if (
    checkpoint.targetFrameId !== source.rootFrameId ||
    (!scoredLoop && (!flat(source.bundle) || !flat(draftBundle)))
  )
    return fail('Only a quiet root cut is supported');
  if (
    scoredLoop &&
    (!scoringLoop(source.bundle) ||
      !scoringLoop(draftBundle) ||
      !isAttributedLoop(source.bundle) ||
      !isAttributedLoop(draftBundle) ||
      Object.keys(source.loopActivations).length !== 0 ||
      source.bundle.graphs[source.bundle.entry]?.nodes[checkpoint.nextTarget.nodeId]?.kind !==
        'loop' ||
      draftBundle.graphs[draftBundle.entry]?.nodes[checkpoint.nextTarget.nodeId]?.kind !== 'loop')
  )
    return fail('Only pre-Loop scored fork is supported');
  const frame = source.frames[source.rootFrameId]!;
  const history = frame.completedNodeOrder.map(id => {
    const step = source.activations[id]!;
    return {
      nodeId: step.nodeId,
      outcome: step.outcome ?? fail('Source checkpoint lacks a committed outcome'),
    };
  });
  let selection: Selection;
  try {
    selection = await select(draftBundle, history);
  } catch {
    return fail('Draft does not replay the frozen historical route');
  }
  if (
    selection.edgeId !== checkpoint.routedEdgeId ||
    canonicalJson(selection.target) !== canonicalJson(checkpoint.nextTarget)
  ) {
    return fail('Draft does not match the frozen checkpoint successor');
  }
  return {
    ...(scoredLoop ? { scoredLoop: true } : {}),
    sourceRunId: source.runId,
    sourceCheckpointId: checkpoint.checkpointId,
    sourceEventSeq: checkpoint.sourceEventSeq,
    sourceBundleDigest: source.bundle.bundleDigest,
    draftBundleDigest: draftBundle.bundleDigest,
    routedEdgeId: selection.edgeId,
    nextTarget: selection.target,
  };
}
