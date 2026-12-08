import type {
  ArtifactRef,
  AssetRef,
  Attempt,
  CompiledEnvelope,
  EdgeDef,
  EvaluationReportPayload,
  ExecStepNode,
  GraphDef,
  GraphInputPortSpec,
  NodeDef,
  PortSpec,
  WorkflowBundle,
} from '../../packages/kernel/src/index.js';
import {
  computeBundleDigest,
  computeCanonicalDigest,
  computeEnvelopeDigest,
  computeGraphDigest,
} from '../../packages/kernel/src/index.js';

export const textPort = { kind: 'text' } as const;
export const reportPort = { kind: 'eval-report' } as const;
export const runner = { id: 'fixture-runner', version: 1 };
export const now = { now: '2026-01-01T00:00:00.000Z' };
export const exec = (
  outputs: Readonly<Record<string, PortSpec>> = {},
  extra: Partial<ExecStepNode> = {},
): ExecStepNode => ({
  kind: 'exec',
  runner,
  config: {},
  inputs: {},
  outputs,
  outcomes: ['ok'],
  ...extra,
});
export const edge = (from: string, outcome: string, target: string, exit = false): EdgeDef => ({
  id: `${from}:${outcome}`,
  from,
  outcome,
  to: exit ? { kind: 'graph_outcome', outcome: target } : { kind: 'node', nodeId: target },
});
export const graph = (
  id: string,
  nodes: Readonly<Record<string, NodeDef>>,
  edges: readonly EdgeDef[],
  outcomes: GraphDef['outcomes'] = { done: { outputs: {} } },
  inputs: Readonly<Record<string, GraphInputPortSpec>> = {},
  entryNodeId = Object.keys(nodes)[0]!,
): GraphDef => ({ id, version: 1, inputs, outcomes, entryNodeId, nodes, edges });
export function bundle(root: GraphDef, ...children: GraphDef[]): WorkflowBundle {
  const entry = computeGraphDigest(root);
  const core = {
    irVersion: 'wf.ir/v1' as const,
    entry,
    graphs: Object.fromEntries(
      [root, ...children].map(graph => [computeGraphDigest(graph), graph]),
    ),
  };
  return { ...core, bundleDigest: computeBundleDigest(core) };
}
export function artifact(
  id: string,
  producerAttemptId: string | null = null,
  extra: Partial<ArtifactRef> = {},
): ArtifactRef {
  return {
    id,
    version: 1,
    digest: computeCanonicalDigest(id),
    kind: 'text',
    producerAttemptId,
    parents: [],
    ...extra,
  };
}
export function envelope(
  attempt: Attempt,
  config: Readonly<Record<string, unknown>> = {},
): CompiledEnvelope {
  const core = {
    plugin: attempt.runner,
    inputs: attempt.bindings,
    payload: { config },
    ...(config.promptRef ? { promptRef: config.promptRef as AssetRef } : {}),
    ...(config.memories ? { memories: config.memories as readonly AssetRef[] } : {}),
  };
  return { ...core, envelopeDigest: computeEnvelopeDigest(core) };
}
export function report(
  id: string,
  candidate: ArtifactRef,
  generator: Attempt | null,
  evaluator: Attempt | null,
  score: number,
  hardGatePassed = true,
  extra: Partial<EvaluationReportPayload> = {},
): ArtifactRef {
  const { id: candidateId, version, digest } = candidate;
  return artifact(id, evaluator?.id ?? null, {
    kind: 'eval-report',
    parents: [{ id: candidateId, version, digest }],
    evalReport: {
      candidatePointer: { id: candidateId, version, digest },
      generatorEnvelopeDigest:
        generator && 'compiledContext' in generator
          ? generator.compiledContext!.envelopeDigest
          : 'external-generator',
      evaluator: {
        ...(evaluator?.runner ?? runner),
        envelopeDigest:
          evaluator && 'compiledContext' in evaluator
            ? evaluator.compiledContext!.envelopeDigest
            : 'external-evaluator',
      },
      evalSpecDigest: 'fixed-eval',
      hardGatePassed,
      metrics: { score },
      ...extra,
    },
  });
}
