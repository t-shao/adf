import { stepMetadata } from '@adf/runtime/host';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { topology, type WorkflowMap } from '../src/analysis/workflow-map.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { displayLabel, runBindings } from '../src/templates/inspection.js';
import { connector, positions, project } from '../src/web/ui/workflow-layout.js';
import { describeNode, inactiveRoute, routeInfo } from '../src/web/ui/workflow-node.js';
import { mermaid, previewBranches, previewFocus, visits } from '../src/web/ui/workflow-path.js';
import { previewCatalog } from '../src/web/workflows.js';
import { workflows } from './sample-workflows.js';

async function workflowPreviews() {
  const catalog = await previewCatalog(workflows.previews())();
  return catalog.map(({ id, definition }) => {
    if (!definition) throw new Error(`Missing graph for ${id}`);
    return { workflow: id, id, definition };
  });
}

it('keeps the generation caption between its endpoints when transposing the map', async () => {
  const compiler = (await workflowPreviews()).find(item => item.id === 'compiler-opt')!;
  const { result, height } = positions(compiler.definition.nodes);
  const from = result.get('generate')!;
  const to = result.get('evaluate')!;
  const { caption } = connector(from, to, true, false);
  expect(caption.x).toBe(project(from, true).x);
  expect(caption.x + 28).toBeLessThan(height);
  expect(caption.y - 11).toBeGreaterThan(project(from, true).y + 28);
  expect(caption.y + 4).toBeLessThan(project(to, true).y - 28);
});

it('keeps captions clear of dense rows, folded links and self loops', () => {
  const { result, height } = positions(['a', 'b', 'c', 'd', 'e']);
  const from = result.get('b')!;
  const to = result.get('c')!;
  const dense = connector(from, to, false, false);
  expect(dense.caption.y - 11).toBeGreaterThan(from.y + 28);
  for (const target of ['a', 'b', 'e']) {
    const { caption } = connector(from, result.get(target)!, true, target === 'a');
    expect(caption.x - 22).toBeGreaterThan(0);
    expect(caption.x + 22).toBeLessThan(height);
    for (const node of result.values()) {
      const { x, y } = project(node, true);
      const clear =
        Math.abs(caption.x - x) > 46 + 22 || caption.y + 4 < y - 28 || caption.y - 11 > y + 28;
      expect(clear).toBe(true);
    }
  }
});

it('separates retry and next captions when a node can also loop to itself', () => {
  const { result } = positions([START, 'check', 'next', 'finish', END]);
  const check = result.get('check')!;
  for (const compact of [true, false]) {
    const retry = connector(check, check, compact, false).caption;
    const next = connector(check, result.get('next')!, compact, false).caption;
    expect(Math.abs(retry.x - next.x) >= 44 || Math.abs(retry.y - next.y) >= 16).toBe(true);
  }
});

it('gets worker roles, named routes and public state fields from all compiled definitions', async () => {
  expect(await previewCatalog()()).toEqual([]);
  const catalog = await workflowPreviews();
  const expected = new Map([
    ['bug-triage', 8],
    ['compiler-opt', 5],
  ]);
  expect(catalog.map(entry => entry.id)).toEqual([...expected.keys()]);
  for (const preview of catalog) {
    const { id, definition } = preview;
    const { nodes, annotations, edges } = definition;
    expect(Object.keys(annotations!).sort()).toEqual(
      nodes.filter(node => !node.startsWith('__')).sort(),
    );
    const conditional = edges.filter(edge => edge.conditional);
    expect(conditional).toHaveLength(expected.get(id)!);
    for (const edge of conditional) {
      expect(edge.route).toBeTruthy();
      expect(mermaid(definition)).toContain(edge.route!);
      expect(routeInfo(preview, edge)[1]).toBe(edge.route);
    }
    for (const node of nodes) {
      if (annotations![node]?.kind === 'worker')
        expect(describeNode(preview, node).engine.label).toBe('未声明');
      else expect(describeNode(preview, node).engine.label).not.toBe('未声明');
    }
  }
  const repair = catalog.find(entry => entry.id === 'bug-triage')!;
  expect(describeNode(repair, 'review').engine.kind).toBe('interrupt');
  expect(describeNode(repair, 'verify')).toMatchObject({
    step: { reads: ['candidate', 'diagnosis', 'iteration', 'maxIterations'] },
    inputs: [],
    outputs: [],
  });
  expect(repair.definition.edges.find(edge => edge.route === 'retry_fix')).toMatchObject({
    source: 'verify',
    target: 'fix',
  });
  const compiler = catalog.find(entry => entry.id === 'compiler-opt')!;
  expect(describeNode(compiler, 'evaluate')).toMatchObject({
    step: { role: 'evaluate' },
    outputs: [],
  });
  expect(describeNode(compiler, 'select').branches).toBe(3);
});

it('focuses only the preview and keeps the selected exits of each native graph', async () => {
  for (const preview of await workflowPreviews()) {
    const { edges, nodes } = preview.definition;
    const original = structuredClone(preview.definition);
    const visible = previewBranches(preview.definition);
    const active = edges.filter(edge => !inactiveRoute(preview, edge));
    for (const id of nodes) {
      const focused = active.filter(edge => visible(edge, id));
      expect(focused.filter(edge => edge.source === id)).toEqual(
        active.filter(edge => edge.source === id),
      );
      expect(focused.filter(edge => !edge.conditional)).toEqual(
        active.filter(edge => !edge.conditional),
      );
    }
    expect(preview.definition).toEqual(original);
  }
});

it('preserves forks without an alternate inbound edge and never invents a link from node order', () => {
  const edges = [
    { source: 'route', target: 'first', conditional: true },
    { source: 'route', target: 'second', conditional: true },
    { source: 'first', target: 'join', conditional: false },
    { source: 'second', target: 'join', conditional: false },
    { source: 'join', target: 'route', conditional: true },
  ];
  const visible = previewBranches({
    nodes: ['route', 'first', 'second', 'join'],
    edges,
  });
  expect(edges.filter(edge => visible(edge, 'first'))).toEqual(edges);
});

it('keeps preset metadata separate from the admitted worker and omits private fields', async () => {
  const profile = {
    generator: {
      runner: 'codex',
      model: 'example-model',
      inline: true,
      strategy: true,
      prompt: 'do not disclose',
      executable: '/private/agent',
      memory: { topics: ['private'] },
    },
    evalSpec: {
      metric: 'latency_ms',
      direction: 'minimize',
      verifier: { text: 'private' },
      testSet: { text: 'private' },
      referenceOutput: { text: 'private' },
      aggregation: 'exact',
      toolchainVersion: 'fixture',
      compilerArgs: [],
      verifierExecutable: '/private/check',
    },
    routerThreshold: 0,
  };
  const bind = () =>
    runBindings({
      maxIterations: 4,
      steps: workflows
        .template('compiler-opt', 'v1')
        .build({ parameters: profile }, new TemplateAssets({})),
    });
  const bindings = bind();
  const compiler = (await workflowPreviews()).find(entry => entry.id === 'compiler-opt')!;
  expect(bindings).toMatchObject({
    source: 'run',
    limit: 4,
    objective: { metric: 'latency_ms', direction: 'minimize', target: 0 },
  });
  const generator = describeNode({ ...compiler, bindings }, 'generate');
  expect(generator.engine.detail).toContain('example-model');
  expect(generator.inputs.map(port => port.name)).toEqual(['baseline', 'incumbent', 'adfMemory']);
  expect(generator.outputs.map(port => port.name)).toEqual(['candidate', 'strategy']);
  expect(JSON.stringify(bindings)).not.toMatch(/private|disclose|executable|prompt|topics/);
  profile.generator.model = '/private/model';
  profile.evalSpec.metric = 'credentials=value';
  expect(() => bind()).toThrow();
  expect(displayLabel('/private/scene', '场景 1')).toBe('场景 1');
  expect(displayLabel('场景-A.1', 'unknown')).toBe('场景-A.1');
});

it('only reads known public metadata and honors worker ports on an unfamiliar graph', () => {
  const definition = topology({
    nodes: {
      process: {
        metadata: {
          trace: 'private',
          adfStep: {
            kind: 'worker',
            role: 'dispatch',
            reads: ['input'],
            writes: ['result'],
            secret: 'private',
          },
        },
      },
      broken: { metadata: { adfStep: { kind: 'state', reads: ['private/value'], writes: [] } } },
    },
    edges: [{ source: 'process', target: 'broken', conditional: true, data: 'private' }],
  });
  expect(JSON.stringify(definition)).not.toContain('private');
  expect(Object.keys(definition.annotations!)).toEqual(['process']);
  const worker = {
    runner: 'shell-exec',
    version: 1,
    inputs: [{ name: 'extra', kind: 'json', optional: true }],
    outputs: [],
  };
  const node = describeNode(
    {
      workflow: 'other',
      definition,
      bindings: { source: 'run', limit: 2, workers: { dispatch: worker } },
    },
    'process',
  );
  expect(node.engine.detail).toContain('角色 dispatch');
  expect(node.inputs).toEqual(worker.inputs);
  expect(node.outputs).toEqual([]);
  expect(describeNode({ workflow: 'other', definition }, 'broken').engine.label).toBe('未声明');
});

it('attaches parallel tasks to their dispatch node and only counts tasks up to the cursor', () => {
  const flow: WorkflowMap = {
    nodes: ['dispatch', 'analyze', 'observe', 'join'],
    edges: [
      { source: 'dispatch', target: 'analyze', conditional: true },
      { source: 'analyze', target: 'join', conditional: false },
    ],
    steps: [
      { nodes: ['dispatch'] },
      { nodes: ['analyze', 'observe', 'analyze', 'analyze', 'analyze'] },
      { nodes: ['join'] },
      { nodes: ['dispatch'] },
      { nodes: ['analyze', 'analyze'] },
      { nodes: ['join'] },
    ],
    partial: false,
    next: [],
  };
  expect(visits(flow, 1).parallel.size).toBe(0);
  const first = visits(flow, 3);
  expect([...first.parallel]).toEqual([['analyze', 4]]);
  expect(first.nodes.get('analyze')).toBe(4);
  expect(first.nodes.get('observe')).toBe(1);
  expect(first.edges.get('dispatch/analyze')).toBe(1);
  expect(first.edges.get('analyze/join')).toBe(1);
  const all = visits(flow, 6);
  expect(all.nodes.get('analyze')).toBe(6);
  expect(all.parallel.get('analyze')).toBe(2);
  expect(all.edges.get('analyze/join')).toBe(2);
});

it('projects a third compiled graph only on request, without executing it or exporting private data', async () => {
  const schema = Annotation.Root({ value: Annotation<number>() });
  const describe = stepMetadata<typeof schema.State>();
  const run = vi.fn(() => ({ value: 4 }));
  const compiled = new StateGraph(schema)
    .addNode('check', run, {
      metadata: { ...describe('state', ['value'], ['value']).metadata, trace: 'private' },
    })
    .addNode('store', run)
    .addEdge(START, 'check')
    .addConditionalEdges('check', () => 'private', { save: 'store', private: END })
    .addEdge('store', END)
    .compile();
  const getGraphAsync = vi.fn(() => compiled.getGraphAsync());
  const source = { id: 'sample', title: '样例', publicRoutes: ['save'], getGraphAsync };
  const entries = previewCatalog([source]);
  expect(getGraphAsync).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([entries(), entries()]);
  expect(getGraphAsync).toHaveBeenCalledTimes(1);
  expect(first).toEqual(second);
  const item = first.find(entry => entry.id === 'sample')!;
  const definition = item.definition!;
  expect(item.title).toBe('样例');
  expect(definition.annotations?.check).toMatchObject({
    kind: 'state',
    reads: ['value'],
    writes: ['value'],
  });
  expect(definition.edges).toContainEqual({
    source: 'check',
    target: 'store',
    conditional: true,
    route: 'save',
  });
  expect(previewFocus(definition)).toBe('check');
  expect(JSON.stringify(item)).not.toMatch(/private|trace|Runnable/);
  expect(mermaid(definition)).toContain('-.->|save|');
  expect(mermaid(definition)).not.toContain('private');
  expect((await previewCatalog()()).some(other => other.id === item.id)).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it('rejects id collisions and retries a failed provider without blocking registered previews', async () => {
  const graph = { nodes: { ready: {} }, edges: [] };
  const getGraphAsync = vi
    .fn(async () => graph)
    .mockRejectedValueOnce(new Error('private failure'));
  const source = { id: 'other', getGraphAsync };
  for (const id of ['compiler-opt', 'bug-triage', 'other', 'a'.repeat(64), '../file']) {
    expect(() => previewCatalog([...workflows.previews(), source, { ...source, id }])).toThrow();
  }
  const entries = previewCatalog([...workflows.previews(), source]);
  const first = await entries();
  expect(first.find(item => item.id === source.id)).toEqual({ id: source.id });
  expect(first.find(item => item.id === 'bug-triage')?.definition).toBeDefined();
  expect((await entries()).find(item => item.id === source.id)?.definition?.nodes).toEqual([
    'ready',
  ]);
  expect(getGraphAsync).toHaveBeenCalledTimes(2);
  expect(() => topology({ nodes: { 'private/path': {} }, edges: [] })).toThrow();
  expect(() => topology({ nodes: {}, edges: [] })).toThrow();
  expect(() => topology({ ...graph, edges: [{ source: 'ready', target: 'unknown' }] })).toThrow();
});

it('bounds the wait for a slow preview without starting duplicate work on refresh', async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const slow = new Promise<void>(resolve => {
      release = resolve;
    });
    const getGraphAsync = vi.fn(async () => {
      await slow;
      return { nodes: { done: {} }, edges: [] };
    });
    const entries = previewCatalog([...workflows.previews(), { id: 'slow', getGraphAsync }]);
    const first = entries();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await first).map(item => item.id)).toContain('compiler-opt');
    expect((await entries()).find(item => item.id === 'slow')?.definition).toBeUndefined();
    expect(getGraphAsync).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect((await entries()).find(item => item.id === 'slow')?.definition?.nodes).toEqual(['done']);
    expect(getGraphAsync).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
