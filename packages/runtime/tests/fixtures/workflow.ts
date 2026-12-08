import { readFileSync } from 'node:fs';
import {
  computeBundleDigest,
  computeGraphDigest,
  type ExecStepNode,
  type GateNode,
  type GraphDef,
  type WorkflowBundle,
} from '@adf/kernel';

export const routerConfig = JSON.parse(
  readFileSync(new URL('./router-config.json', import.meta.url), 'utf8'),
) as Readonly<Record<string, unknown>>;

export function router(
  config: Readonly<Record<string, unknown>> = routerConfig,
  activationMode: 'auto' | 'explicit' = 'explicit',
): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'builtin:router', version: 1 },
    config,
    inputs: {},
    outputs: {},
    outcomes: ['pass', 'reject'],
    activationMode,
  };
}

export function bundleFor(
  nodes: Readonly<Record<string, ExecStepNode | GateNode>> = { route: router() },
): WorkflowBundle {
  const ids = Object.keys(nodes);
  const graph: GraphDef = {
    id: 'workflow',
    version: 1,
    inputs: {},
    outcomes: { done: { outputs: {} } },
    entryNodeId: ids[0]!,
    nodes,
    edges: ids.flatMap((nodeId, index) =>
      nodes[nodeId]!.outcomes.map(outcome => ({
        id: `${nodeId}-${outcome}`,
        from: nodeId,
        outcome,
        to:
          ids[index + 1] === undefined
            ? { kind: 'graph_outcome', outcome: 'done' }
            : { kind: 'node', nodeId: ids[index + 1]! },
      })),
    ),
  };
  const graphDigest = computeGraphDigest(graph);
  const content = {
    irVersion: 'wf.ir/v1' as const,
    entry: graphDigest,
    graphs: { [graphDigest]: graph },
  };
  return { ...content, bundleDigest: computeBundleDigest(content) };
}
