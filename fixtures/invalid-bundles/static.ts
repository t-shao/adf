import type { GraphDef, LoopNode, WorkflowBundle } from '../../packages/kernel/src/index.js';
import { computeBundleDigest, computeGraphDigest } from '../../packages/kernel/src/index.js';
import { searchTemplate } from '../scenarios/benchmarks.js';
import { bundle, edge, exec, graph as makeGraph, textPort } from '../templates/kernel.js';

export function diamond(
  options: { missing?: boolean; dead?: boolean; shadow?: boolean; explicit?: boolean } = {},
) {
  const graph = makeGraph(
    'diamond',
    {
      start: exec({}, { outcomes: ['a', 'b'] }),
      a: exec({ value: textPort }),
      b: exec(options.missing ? {} : { value: textPort }),
      ...(options.shadow
        ? {
            gate: {
              kind: 'gate' as const,
              inputs: {},
              outcomes: ['reject'] as const,
              rejectFeedbackOutput: { port: 'value', spec: { kind: 'json' as const } },
            },
          }
        : {}),
      join: exec(
        {},
        {
          inputs: { value: { ...textPort, required: true } },
          ...(options.explicit ? { activationMode: 'explicit' } : {}),
        },
      ),
      ...(options.dead ? { dead: exec() } : {}),
    },
    [
      edge('start', 'a', 'a'),
      edge('start', 'b', 'b'),
      edge('a', 'ok', options.shadow ? 'gate' : 'join'),
      edge('b', 'ok', 'join'),
      ...(options.shadow ? [edge('gate', 'reject', 'join')] : []),
      edge('join', 'ok', 'done', true),
      ...(options.dead ? [edge('dead', 'ok', 'join')] : []),
    ],
  );
  return bundle(graph);
}
export function badBundles(): Record<string, WorkflowBundle> {
  const simple = makeGraph('simple', { A: exec(), B: exec() }, [
    edge('A', 'ok', 'B'),
    edge('B', 'ok', 'done', true),
  ]);
  const good = bundle(simple);
  const mismatched = { ...good, graphs: { [good.entry]: { ...simple, version: 2 } } };
  const loop = searchTemplate();
  const node = loop.root.nodes.search as LoopNode;
  const modified = (patch: Partial<LoopNode>, body = loop.body) =>
    bundle(
      {
        ...loop.root,
        nodes: { search: { ...node, ...patch, bodyGraphDigest: computeGraphDigest(body) } },
      },
      body,
    );
  let child = makeGraph('leaf', { x: exec() }, [edge('x', 'ok', 'done', true)]);
  const graphs: GraphDef[] = [child];
  for (let i = 0; i < 4; i++) {
    child = makeGraph(
      `call-${i}`,
      {
        x: {
          kind: 'call',
          graphDigest: computeGraphDigest(child),
          inputMap: {},
          outputMaps: { done: {} },
        },
      },
      [edge('x', 'done', 'done', true)],
    );
    graphs.push(child);
  }
  const recursive = makeGraph(
    'recursive',
    { x: { kind: 'call', graphDigest: 'recursive', inputMap: {}, outputMaps: { done: {} } } },
    [edge('x', 'done', 'done', true)],
  );
  const recCore = { irVersion: 'wf.ir/v1' as const, entry: 'recursive', graphs: { recursive } };
  return {
    digest: { ...mismatched, bundleDigest: computeBundleDigest(mismatched) },
    bundleDigest: { ...good, bundleDigest: 'bad' },
    cycle: bundle({ ...simple, edges: [edge('A', 'ok', 'B'), edge('B', 'ok', 'A')] }),
    recursive: { ...recCore, bundleDigest: computeBundleDigest(recCore) },
    deep: bundle(child, ...graphs.slice(0, -1)),
    missingEdge: bundle({ ...simple, edges: [edge('A', 'ok', 'B')] }),
    extraEdge: bundle({
      ...simple,
      edges: [...simple.edges, { ...edge('B', 'ok', 'done', true), id: 'duplicate' }],
    }),
    overlap: modified({ inputMap: { incumbent: 'input' } }),
    requiredInjection: modified(
      {},
      { ...loop.body, inputs: { ...loop.body.inputs, incumbent: { ...textPort, required: true } } },
    ),
    reserved: modified({ stopOutcomes: ['aborted_exhausted'] }),
    budget: modified({ budget: { maxIterations: 0 } }),
    emptyMetric: modified({
      selection: { ...node.selection, objectiveMetric: '' } as LoopNode['selection'],
    }),
    carryWithoutSeed: modified(
      { carry: { incumbent: { fromBodyOutputPort: 'candidate' } } },
      { ...loop.body, inputs: { ...loop.body.inputs, incumbent: { ...textPort, required: true } } },
    ),
  };
}
