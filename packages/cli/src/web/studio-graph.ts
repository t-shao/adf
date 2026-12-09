import {
  canonicalJson,
  type ExecStepNode,
  type GraphDef,
  type GraphPathStep,
  type LoopNode,
  type WorkflowBundle,
} from '@adf/kernel';

export interface Location {
  readonly graphPath: readonly GraphPathStep[];
  readonly nodeId: string;
}

export interface FutureNode extends Location {
  readonly graphId: string;
  readonly node: ExecStepNode;
}

export interface FutureLoop extends Location {
  readonly node: LoopNode;
}

export function graphAt(bundle: WorkflowBundle, path: readonly GraphPathStep[]): GraphDef {
  let graph = bundle.graphs[bundle.entry]!;
  for (const step of path) {
    const node = graph.nodes[step.nodeId];
    if (node?.kind === 'call' && step.slot === 'call') {
      graph = bundle.graphs[node.graphDigest]!;
    } else if (node?.kind === 'loop' && step.slot === 'loop_body') {
      graph = bundle.graphs[node.bodyGraphDigest]!;
    } else {
      throw new Error('Invalid checkpoint graph path');
    }
  }
  return graph;
}

export function locationKey(location: Location): string {
  return canonicalJson([location.graphPath, location.nodeId]);
}

export function allExecNodes(
  bundle: WorkflowBundle,
  graphPath: readonly GraphPathStep[] = [],
): FutureNode[] {
  const result: FutureNode[] = [];
  const queue: { graphPath: readonly GraphPathStep[]; graph: GraphDef }[] = [
    { graphPath, graph: graphAt(bundle, graphPath) },
  ];
  const seen = new Set<string>();
  while (queue.length) {
    const current = queue.shift()!;
    const visitKey = canonicalJson(current.graphPath);
    if (seen.has(visitKey)) continue;
    seen.add(visitKey);
    const graph = current.graph;
    for (const [nodeId, node] of Object.entries(graph.nodes)) {
      if (node.kind === 'exec') {
        result.push({ graphPath: current.graphPath, nodeId, graphId: graph.id, node });
      } else if (node.kind === 'call') {
        queue.push({
          graphPath: [...current.graphPath, { nodeId, slot: 'call' }],
          graph: bundle.graphs[node.graphDigest]!,
        });
      } else if (node.kind === 'loop') {
        queue.push({
          graphPath: [...current.graphPath, { nodeId, slot: 'loop_body' }],
          graph: bundle.graphs[node.bodyGraphDigest]!,
        });
      }
    }
  }
  return result;
}
