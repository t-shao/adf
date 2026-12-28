import { expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowMap } from '../src/analysis/workflow-map.js';
import { describeNode, observedTargets, routeInfo } from '../src/web/ui/workflow-node.js';
import { latestIndex, recentDestination } from '../src/web/ui/workflow-path.js';

it('does not present the previous iteration as a decision on a pending node', () => {
  const flow: WorkflowMap = {
    nodes: ['prepare', 'measure'],
    edges: [
      { source: 'prepare', target: 'measure', conditional: true },
      { source: 'measure', target: 'prepare', conditional: true },
    ],
    steps: [{ nodes: ['prepare'], observation: 'old' }, { nodes: ['measure'] }],
    next: ['prepare'],
    partial: false,
    paused: true,
  };
  expect(recentDestination(flow, 'prepare', 1)).toEqual(['measure']);
  expect(recentDestination(flow, 'measure', 2)).toEqual(['prepare']);
  expect(recentDestination(flow, 'prepare', 2)).toEqual([]);
  expect(latestIndex(flow, 'prepare', 2)).toBe(-1);
  expect(latestIndex(flow, 'prepare', 2, true)).toBe(0);
  const loop = { ...flow, steps: [flow.steps[0]!] };
  expect(latestIndex(loop, 'prepare', 1)).toBe(-1);
  expect(latestIndex(loop, 'prepare', 1, true)).toBe(0);
});

it('keeps familiar node names and routes local to their own workflow', () => {
  const route = { source: 'review', target: 'verify', conditional: true, route: 'approved' };
  const definition: WorkflowDefinition = {
    nodes: ['review', 'verify'],
    edges: [route],
    annotations: {
      review: { kind: 'worker', role: 'verify', reads: ['request'], writes: ['reply'] },
    },
  };
  const context = { workflow: 'external', definition };
  expect(routeInfo(context, route)).toEqual(['按条件', 'approved']);
  expect(describeNode(context, 'review')).toMatchObject({
    label: 'review',
    engine: { label: '未声明' },
    input: 'request',
    output: 'reply',
  });
  const worker = {
    runner: 'custom',
    inputs: [{ name: 'query', kind: 'json' }],
    outputs: [],
  };
  const known = describeNode(
    { ...context, bindings: { source: 'run', limit: 3, workers: { verify: worker } } },
    'review',
  );
  expect(known.engine.label).toBe('custom');
  expect(known.inputs).toEqual(worker.inputs);
  expect(known.outputs).toEqual([]);
  expect(known.input).toBe('query');
});

it('uses registered metadata even for familiar node names', () => {
  const definition: WorkflowDefinition = {
    nodes: ['review', 'verify'],
    edges: [],
    annotations: {
      review: { kind: 'interrupt', reads: [], writes: [] },
      verify: { kind: 'worker', role: 'verify', reads: [], writes: [] },
    },
  };
  const repair = { workflow: 'bug-triage', definition };
  expect(describeNode(repair, 'review').engine.kind).toBe('interrupt');
  expect(describeNode({ ...repair, workflow: 'external' }, 'review').engine.kind).toBe('interrupt');
  expect(describeNode(repair, 'verify').output).not.toContain('回归记录');
  const verify = { runner: 'shell-exec', outputs: [{ name: 'regression', kind: 'file' }] };
  expect(
    describeNode(
      { ...repair, bindings: { source: 'preset', workers: { verify }, limit: 1 } },
      'verify',
    ).output,
  ).toBe('regression');
});

it('uses actual agent and port information before template defaults', () => {
  const definition: WorkflowDefinition = {
    nodes: ['generate'],
    edges: [],
    annotations: { generate: { kind: 'worker', role: 'generate', reads: [], writes: [] } },
  };
  const generate = { runner: 'agy', inputs: [], outputs: [] };
  const node = describeNode(
    {
      workflow: 'compiler-opt',
      definition,
      bindings: { source: 'run', limit: 1, workers: { generate } },
    },
    'generate',
  );
  expect(node.engine.label).toBe('AGY');
  expect(node.inputs).toEqual([]);
  expect(node.outputs).toEqual([]);
});

it('counts one Send transition regardless of fan-out and avoids ambiguous branches', () => {
  const flow: WorkflowMap = {
    nodes: ['fork', 'map', 'other', 'join'],
    edges: [
      { source: 'fork', target: 'map', conditional: true },
      { source: 'map', target: 'join', conditional: false },
      { source: 'other', target: 'join', conditional: true },
    ],
    annotations: { map: { kind: 'parallel', reads: ['item'], writes: ['results'] } },
    partial: false,
    steps: [{ nodes: ['fork'] }, { nodes: ['map', 'map', 'other'] }],
    next: ['join'],
  };
  expect(describeNode({ workflow: 'external', definition: flow }, 'map').engine.kind).toBe(
    'parallel',
  );
  expect(recentDestination(flow, 'fork', 1)).toEqual(['map']);
  expect(recentDestination(flow, 'map', 2)).toEqual(['join']);
  expect(recentDestination(flow, 'other', 2)).toEqual([]);
  const ambiguous = {
    ...flow,
    edges: flow.edges.map(edge => ({ ...edge, conditional: true })),
  };
  expect(recentDestination(ambiguous, 'map', 2)).toEqual([]);
  expect(recentDestination(ambiguous, 'other', 2)).toEqual([]);
  const another = { source: 'fork', target: 'map', conditional: true, route: 'retry' };
  flow.edges.push(another);
  expect(observedTargets(flow, ['fork'], ['map'], 'fork')).toEqual([]);
});
