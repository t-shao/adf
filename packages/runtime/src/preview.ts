import { randomUUID } from 'node:crypto';
import {
  type ActionIntent,
  type AdvanceResult,
  advance,
  applyEvents,
  type CallFrame,
  canonicalJson,
  type FlowRequestedSignal,
  type GraphDef,
  type GraphPathStep,
  initFork,
  type KernelEvent,
  type NodeDef,
  type RunFactsProjection,
  type WorkflowBundle,
} from '@adf/kernel';
import type { PreviewResult } from '@adf/plugin-sdk';
import { type PreviewParams, RpcFault } from '@adf/protocol';
import type { CompileIntent, Compiler } from './compiler.js';

export const previewMeta = { now: '1970-01-01T00:00:00.000Z' };
export interface RunSnapshot {
  readonly facts: RunFactsProjection;
  readonly events: readonly KernelEvent[];
}

export function accepted(result: AdvanceResult): void {
  if (!result.outcome.accepted) {
    const kernelCode = result.outcome.code;
    const stale = kernelCode.startsWith('stale_') || kernelCode === 'binding_digest_mismatch';
    throw new RpcFault(stale ? 'stale_conflict' : 'validation_failed', result.outcome.message, {
      kernelCode,
    });
  }
}

export function simulateSubmit(
  facts: RunFactsProjection,
  activationId: string,
): { facts: RunFactsProjection; intent: CompileIntent; result: AdvanceResult } {
  const signal: FlowRequestedSignal = {
    id: '__preview__',
    kind: 'FlowRequested',
    action: 'submit',
    actorId: '__preview__',
    targetActivationId: activationId,
  };
  const result = advance(facts, signal, previewMeta);
  accepted(result);
  const intent = result.intents.find(
    (intent): intent is CompileIntent => intent.kind === 'compile',
  );
  if (!intent) {
    throw new RpcFault('invalid_params', 'No compile intent produced');
  }
  return { facts: applyEvents(facts, result.events), intent, result };
}

function compilePreview(
  compiler: Compiler,
  facts: RunFactsProjection,
  intent: CompileIntent,
): PreviewResult {
  const envelope = compiler.compile(facts, intent);
  const dryRun = compiler.registry.get(intent.runner).dryRun?.(envelope);
  return {
    status: 'compiled',
    envelope,
    envelopeDigest: envelope.envelopeDigest,
    ...(dryRun === undefined ? {} : { dryRun }),
  };
}

function activationPreview(
  compiler: Compiler,
  facts: RunFactsProjection,
  activationId: string,
): PreviewResult {
  const activation = Object.hasOwn(facts.activations, activationId)
    ? facts.activations[activationId]
    : undefined;
  if (!activation) {
    throw new RpcFault('invalid_params', 'Unknown activation');
  }
  if (activation.nodeKind !== 'exec') {
    return { status: 'not_exec', message: 'Activation is not an exec node' };
  }
  if (activation.status !== 'awaiting_submit') {
    return { status: 'not_awaiting_submit', message: 'Activation is not awaiting submit' };
  }
  const simulated = simulateSubmit(facts, activationId);
  return compilePreview(compiler, simulated.facts, simulated.intent);
}

function upstreamNodes(graph: GraphDef, nodeId: string): Set<string> {
  const upstream = new Set<string>();
  const queue = [nodeId];
  for (const target of queue) {
    for (const edge of graph.edges) {
      if (edge.to.kind === 'node' && edge.to.nodeId === target && !upstream.has(edge.from)) {
        upstream.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  return upstream;
}

function reachableNodes(graph: GraphDef, nodeId: string): Set<string> {
  const reachable = new Set([nodeId]);
  const queue = [nodeId];
  for (const source of queue) {
    for (const edge of graph.edges) {
      if (edge.from === source && edge.to.kind === 'node' && !reachable.has(edge.to.nodeId)) {
        reachable.add(edge.to.nodeId);
        queue.push(edge.to.nodeId);
      }
    }
  }
  return reachable;
}

function outputPorts(node: NodeDef, outcome: string): string[] {
  switch (node.kind) {
    case 'exec':
      return Object.keys(node.outputs);
    case 'gate':
      return outcome === 'pass'
        ? [...(node.publishApprovedInputs ?? Object.keys(node.inputs))]
        : outcome === 'reject' && node.rejectFeedbackOutput
          ? [node.rejectFeedbackOutput.port]
          : [];
    case 'call':
      return Object.keys(node.outputMaps[outcome] ?? {});
    case 'loop':
      if (node.selection.kind === 'last_or_early_exit') {
        return Object.keys(node.selection.outputMaps[outcome] ?? {});
      }
      return outcome === 'target_met' || outcome === 'completed_with_incumbent'
        ? [node.selection.bestCandidateParentPort, node.selection.bestReportParentPort]
        : [];
  }
}

function pendingPorts(
  facts: RunFactsProjection,
  graph: GraphDef,
  nodeId: string,
  frame: CallFrame | undefined,
): string[] {
  const node = graph.nodes[nodeId]!;
  if (node.kind !== 'exec') {
    return [];
  }
  const available = new Map(Object.entries(frame?.inputBindings ?? {}));
  const completed = new Set<string>();
  for (const activationId of frame?.completedNodeOrder ?? []) {
    const activation = facts.activations[activationId]!;
    completed.add(activation.nodeId);
    for (const [port, ref] of Object.entries(activation.producedArtifacts)) {
      available.set(port, ref);
    }
  }
  const currentNodeId = frame?.currentActivationId
    ? facts.activations[frame.currentActivationId]?.nodeId
    : undefined;
  const reachable = currentNodeId === undefined ? undefined : reachableNodes(graph, currentNodeId);
  const ancestors = upstreamNodes(graph, nodeId);
  ancestors.add(nodeId);
  const mutablePorts = new Set(
    graph.edges.flatMap(edge => {
      if (
        edge.from === nodeId ||
        completed.has(edge.from) ||
        (reachable !== undefined && !reachable.has(edge.from)) ||
        edge.to.kind !== 'node' ||
        !ancestors.has(edge.to.nodeId)
      ) {
        return [];
      }
      return outputPorts(graph.nodes[edge.from]!, edge.outcome);
    }),
  );
  return Object.entries(node.inputs).flatMap(([port, spec]) => {
    const sourcePort = spec.fromPort ?? port;
    const ref = available.get(sourcePort);
    return !ref ||
      ref.kind !== spec.kind ||
      (spec.schemaRef !== undefined && ref.schemaRef !== spec.schemaRef) ||
      mutablePorts.has(sourcePort)
      ? [port]
      : [];
  });
}

function graphAtPath(bundle: WorkflowBundle, path: readonly GraphPathStep[]): GraphDef | undefined {
  let graph: GraphDef | undefined = bundle.graphs[bundle.entry];
  for (const step of path) {
    const node = graph?.nodes[step.nodeId];
    if (node?.kind === 'call' && step.slot === 'call') {
      graph = bundle.graphs[node.graphDigest];
    } else if (node?.kind === 'loop' && step.slot === 'loop_body') {
      graph = bundle.graphs[node.bodyGraphDigest];
    } else {
      return undefined;
    }
  }
  return graph;
}

function sameGraphPath(
  left: readonly GraphPathStep[] | undefined,
  right: readonly GraphPathStep[] | undefined,
): boolean {
  return right === undefined || canonicalJson(left ?? []) === canonicalJson(right);
}

function pending(
  facts: RunFactsProjection,
  nodeId: string,
  targetGraphPath?: readonly GraphPathStep[],
): PreviewResult {
  // Prefer an active frame matching targetGraphPath (or containing targetNodeId).
  const frames = Object.values(facts.frames).filter(frame => frame.status === 'active');
  const frame = frames.find(
    frame =>
      sameGraphPath(frame.graphPath, targetGraphPath) &&
      Object.hasOwn(facts.bundle.graphs[frame.graphDigest]!.nodes, nodeId),
  );
  const graph = frame
    ? facts.bundle.graphs[frame.graphDigest]!
    : targetGraphPath !== undefined
      ? (() => {
          const candidate = graphAtPath(facts.bundle, targetGraphPath);
          return candidate && Object.hasOwn(candidate.nodes, nodeId) ? candidate : undefined;
        })()
      : Object.values(facts.bundle.graphs).find(candidate =>
          Object.hasOwn(candidate.nodes, nodeId),
        );
  if (!graph) {
    throw new RpcFault('invalid_params', 'Unknown target node');
  }
  if (graph.nodes[nodeId]!.kind !== 'exec') {
    return { status: 'not_exec', message: 'Target is not an exec node' };
  }
  return { status: 'pending_bindings', pendingBindings: pendingPorts(facts, graph, nodeId, frame) };
}

function draftPreview(
  compiler: Compiler,
  source: RunSnapshot,
  params: Extract<PreviewParams, { mode: 'draft' }>,
): PreviewResult {
  compiler.validateBundle(params.draftBundle);
  const excluded = new Set([
    source.facts.runId,
    ...(source.facts.baseline.forkOrigin?.ancestorRunIds ?? []),
  ]);
  let newRunId: string;
  do {
    newRunId = `__preview__:${randomUUID()}`;
  } while (excluded.has(newRunId));
  const result = initFork(
    {
      newRunId,
      sourceEvents: source.events,
      checkpointId: params.checkpointId,
      draftBundle: params.draftBundle,
      runMode: 'debug',
    },
    previewMeta,
  );
  if (!result.outcome.accepted) {
    throw new RpcFault('fork_rejected', result.outcome.message, {
      diagnostics: 'diagnostics' in result ? result.diagnostics : [],
    });
  }
  const facts = applyEvents(null, result.events);
  const targetMatches = (nodeId: string, frameId: string) =>
    (params.targetNodeId === undefined || params.targetNodeId === nodeId) &&
    sameGraphPath(facts.frames[frameId]?.graphPath, params.targetGraphPath);
  const intent = result.intents.find(
    (intent: ActionIntent): intent is CompileIntent =>
      intent.kind === 'compile' &&
      targetMatches(
        facts.attempts[intent.attemptId]!.nodeId,
        facts.attempts[intent.attemptId]!.frameInstanceId,
      ),
  );
  if (intent?.kind === 'compile') {
    return compilePreview(compiler, facts, intent);
  }
  const activation = Object.values(facts.activations).find(
    activation =>
      activation.status === 'awaiting_submit' &&
      targetMatches(activation.nodeId, activation.frameInstanceId),
  );
  if (activation && params.simulateSubmit !== false) {
    return activationPreview(compiler, facts, activation.activationId);
  }
  if (params.targetNodeId !== undefined) {
    return pending(facts, params.targetNodeId, params.targetGraphPath);
  }
  return { status: 'not_awaiting_submit', message: 'No eligible exec activation' };
}

function computePreview(
  compiler: Compiler,
  getRun: (id: string) => RunSnapshot,
  params: PreviewParams,
): PreviewResult {
  if (params.mode === 'draft') {
    return draftPreview(compiler, getRun(params.sourceRunId), params);
  }
  const { facts } = getRun(params.runId);
  if (params.mode === 'activation') {
    return activationPreview(compiler, facts, params.targetActivationId);
  }
  if (params.mode !== 'recorded') {
    throw new RpcFault('invalid_params');
  }
  const attempt = Object.hasOwn(facts.attempts, params.attemptId)
    ? facts.attempts[params.attemptId]
    : undefined;
  if (!attempt) {
    throw new RpcFault('invalid_params', 'Unknown attempt');
  }
  if (!('compiledContext' in attempt) || !attempt.compiledContext) {
    return { status: 'no_recorded_envelope', attemptStatus: attempt.status };
  }
  const envelope = attempt.compiledContext;
  const dryRun = compiler.registry.get(envelope.plugin).dryRun?.(envelope);
  return {
    status: 'compiled',
    envelope,
    envelopeDigest: envelope.envelopeDigest,
    ...(dryRun === undefined ? {} : { dryRun }),
  };
}

export function preview(
  compiler: Compiler,
  getRun: (id: string) => RunSnapshot,
  params: PreviewParams,
): PreviewResult {
  return structuredClone(computePreview(compiler, getRun, params));
}
