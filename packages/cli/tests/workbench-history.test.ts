import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArtifactRef } from '@adf/kernel';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished, vi } from 'vitest';
import { handle } from '../src/analysis/catalog.js';
import { baseView, outcome, query } from '../src/analysis/model.js';
import {
  copyNode,
  type RatioMetric,
  type RegisteredWorkflow,
  type WorkflowHistory,
} from '../src/index.js';
import type { RunSummary } from '../src/web/contracts.js';
import { RecordedRuns } from '../src/web/history.js';
import { insights, pair } from '../src/web/ui/compare.js';
import { families } from '../src/web/ui/lineage.js';
import { filterRuns } from '../src/web/ui/lists.js';
import { overview } from '../src/web/ui/orientation.js';
import { describeNode } from '../src/web/ui/workflow-node.js';
import { visits } from '../src/web/ui/workflow-path.js';
import { Workbench } from '../src/web/workbench.js';
import { WorkflowRegistry } from '../src/workflows/registry.js';
import { submissionId, Workspace } from '../src/workspace.js';

const match = { source: 'private-input', evaluator: 'private-evaluator', cohort: 'private-group' };
const metric = { key: 'duration', label: '相对速度', unit: 'ms', direction: 'minimize' } as const;

function sample(key: string): WorkflowHistory {
  return {
    workflow: 'study',
    key,
    title: '试验',
    graph: { nodes: { measure: {}, gate: {} }, edges: [{ source: 'measure', target: 'gate' }] },
    steps: [{ nodes: ['measure'], round: 1, observation: '完成' }],
    next: ['gate'],
    paused: true,
    partial: false,
    trend: {
      metrics: [{ ...metric, node: 'measure' }],
      points: [
        { round: 0, metrics: { duration: 0 } },
        { round: 1, metrics: { duration: 5 }, selected: true },
      ],
    },
    match,
    ratioMetric: { ...metric, samples: { 'private-a': 8, 'private-b': 2, 'private-c': 5 } },
  };
}

it('projects historical LangGraph structure and supersteps without retaining runtime objects', async () => {
  const worker = vi.fn(() => ({}));
  const graph = new StateGraph(Annotation.Root({ value: Annotation<number>() }))
    .addNode('measure', worker, {
      metadata: {
        adfStep: { kind: 'parallel', reads: ['value'], writes: ['value'] },
        private: 'private-data',
      },
    })
    .addNode('gate', worker)
    .addEdge(START, 'measure')
    .addConditionalEdges('measure', () => 'done', { done: 'gate', 'private-route': END })
    .addEdge('gate', END)
    .compile();
  const steps = [
    { nodes: [START] },
    {
      nodes: ['measure', 'measure'],
      round: 1,
      observation: '两次采样',
      intervalMs: 12,
      input: 'private-payload',
    },
  ];
  const item = {
    ...sample('private-id'),
    graph: await graph.getGraphAsync(),
    steps,
    publicRoutes: ['done'],
    nodeLabels: { measure: '测量', extra: 'private-title' },
    approval: 'private-approval',
  };
  const runs = new RecordedRuns([item]);
  steps[1]!.nodes.pop();
  item.next = [];
  item.nodeLabels.measure = 'new';
  item.trend!.points[1]!.metrics!.duration = 92;
  const { id } = runs.summaries[0]!;
  expect(id).toMatch(/^h[0-9a-f]{23}$/);
  expect(runs.read(id, false)).not.toHaveProperty('flow');
  const detail = runs.read(id, true);
  expect(detail).toMatchObject({
    phase: 'recorded',
    recording: { state: 'paused' },
    canResume: false,
    canCancel: false,
    outputs: [],
    flow: {
      paused: true,
      next: ['gate'],
      steps: [{ nodes: [START] }, { nodes: ['measure', 'measure'], observation: '两次采样' }],
    },
  });
  expect(outcome(detail)).toBe('recorded');
  const flow = detail.flow!;
  expect(describeNode({ definition: flow, workflow: 'study' }, 'measure')).toMatchObject({
    label: '测量',
    engine: { kind: 'parallel' },
  });
  expect(flow.edges).toContainEqual({
    source: 'measure',
    target: 'gate',
    conditional: true,
    route: 'done',
  });
  expect(visits(flow, 2).parallel.get('measure')).toBe(2);
  expect(detail.trend!.points.map(point => point.metrics?.duration)).toEqual([0, 5]);
  expect(JSON.stringify(detail)).not.toContain('private-');
  expect(worker).not.toHaveBeenCalled();
});

function comparison(right: WorkflowHistory, left = sample('left')) {
  const runs = new RecordedRuns([left, right]);
  const [first, second] = runs.summaries;
  return runs.compare(first!.id, second!.id);
}

it('pairs positive observations by id, counts ties, and keeps delivery and measurements separate', () => {
  const left = sample('first');
  const right = sample('second');
  right.ratioMetric = { ...metric, samples: { 'private-b': 4, 'private-c': 5, 'private-a': 1 } };
  right.graph = { ...right.graph, nodes: { prepare: {}, ...right.graph.nodes } };
  right.trend!.points.push({ round: 2, metrics: null });
  const result = comparison(right, left);
  expect(result.same).toMatchObject({
    source: true,
    evaluator: true,
    cohort: true,
    definition: false,
  });
  expect(result.trends![1].points.at(-1)!.metrics).toEqual({ duration: null });
  expect(result.paired).toMatchObject({ better: 1, tied: 1, worse: 1 });
  expect(result.paired!.ratio).toBeCloseTo(Math.cbrt(4), 12);
  expect(comparison(left, right).paired!.ratio).toBeCloseTo(1 / Math.cbrt(4), 12);
  expect(result).not.toHaveProperty('delta');
  expect(JSON.stringify(result)).not.toContain('private-');
  expect(insights(result)).toContain('对照相对基准');
  const higher = { ...metric, direction: 'maximize' as const };
  const increase = comparison(
    { ...right, ratioMetric: { ...higher, samples: { item: 4 } } },
    { ...left, ratioMetric: { ...higher, samples: { item: 2 } } },
  );
  expect(increase.paired).toMatchObject({ ratio: 2, better: 1, worse: 0 });
});

it('only overlays explicit peers with compatible, complete measurements', () => {
  const original = sample('sample');
  const readings = original.ratioMetric!;
  const variants: Partial<WorkflowHistory>[] = [
    { workflow: 'another' },
    { partial: true },
    { failed: true },
    { match: { ...match, source: 'other' } },
    { match: { ...match, evaluator: 'other' } },
    { match: { ...match, cohort: 'other' } },
    { ratioMetric: { ...readings, unit: 's' } },
    { ratioMetric: { ...readings, direction: 'maximize' } },
    { ratioMetric: { ...readings, key: 'other' } },
    { ratioMetric: { ...metric, samples: { 'private-a': 8 } } },
    { ratioMetric: { ...metric, samples: { 'private-a': 8, 'private-b': 2, other: 5 } } },
  ];
  for (const variant of variants) {
    const result = comparison({ ...original, ...variant });
    expect(result.paired).toBeUndefined();
    expect(result.trends).toBeUndefined();
    expect(insights(result)).toContain('并列');
  }
  delete original.match;
  expect(comparison(original).same.source).toBeNull();
  expect(comparison(original).paired).toBeUndefined();
  const other = sample('peer');
  delete original.ratioMetric;
  delete other.ratioMetric;
  original.match = match;
  expect(comparison(original, other).trends).toHaveLength(2);
  original.trend!.metrics[0]!.unit = 's';
  expect(comparison(original, other).trends).toBeUndefined();
  const partial = comparison({ ...original, partial: true, next: [], paused: true });
  expect(partial.right.recording?.state).toBe('partial');
});

it('rejects ambiguous keys, unknown nodes, positional samples and invalid metrics at registration', () => {
  const item = sample('one');
  expect(() => new RecordedRuns([item, item])).toThrow(/Duplicate/);
  const invalid: Partial<WorkflowHistory>[] = [
    { workflow: 'bug-triage' },
    { workflow: '../path' },
    { next: ['unknown'] },
    { steps: [{ nodes: ['unknown'] }] },
    { steps: [{ nodes: ['gate'], intervalMs: -1 }] },
    { limit: 0 },
    { ratioMetric: { ...metric, samples: { test: 0 } } },
    { ratioMetric: { ...metric, samples: { test: Infinity } } },
    { ratioMetric: { ...metric, samples: [1, 2] as unknown as Record<string, number> } },
    { trend: { ...item.trend!, points: [{ round: 1, metrics: { duration: NaN } }] } },
    { trend: { ...item.trend!, points: item.trend!.points.toReversed() } },
    { trend: { ...item.trend!, metrics: [{ ...metric, node: 'unknown' }] } },
  ];
  for (const update of invalid) expect(() => new RecordedRuns([{ ...item, ...update }])).toThrow();
});

it('rejects non-boolean history flags from JavaScript providers', () => {
  const item = sample('flags');
  for (const value of [1, 'true', null]) {
    const invalid = value as unknown as boolean;
    const changes: Partial<WorkflowHistory>[] = [
      { partial: invalid },
      { failed: invalid },
      { paused: invalid },
      { steps: [{ nodes: ['measure'], reviewed: invalid }] },
      { trend: { ...item.trend!, points: [{ round: 0, metrics: null, selected: invalid }] } },
      {
        graph: {
          nodes: item.graph.nodes,
          edges: [{ source: 'measure', target: 'gate', conditional: invalid }],
        },
      },
    ];
    for (const change of changes) {
      expect(() => new RecordedRuns([{ ...item, ...change }])).toThrow();
    }
  }
});

it('only ranks verified deliveries together when their paired measurements match', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-ranking-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const registry = fileURLToPath(
    new URL('../../../examples/registered-workflow/profiles.json', import.meta.url),
  );
  const reports = new Map<string, { score: number; ratioMetric?: RatioMetric }>();
  const state = Annotation.Root({ source: Annotation<ArtifactRef>() });
  const output = { role: 'publish', key: 'publish/1', port: 'exported' };
  const workflow: RegisteredWorkflow = {
    id: 'text-export',
    revision: 'v1',
    objective: { metric: 'checked', direction: 'maximize' },
    bind: () => ({ publish: copyNode('source', output.port) }),
    graph: ({ execute }) =>
      new StateGraph(state)
        .addNode('publish', async ({ source }) => {
          await execute({ role: output.role, key: output.key, inputs: { source } });
          return {};
        })
        .addEdge(START, 'publish')
        .addEdge('publish', END),
    complete: (_, { runId }) => ({
      status: 'verified',
      outputs: [output],
      ...reports.get(runId)!,
    }),
  };
  const workspace = new Workspace(directory, registry, true, new WorkflowRegistry([workflow]));
  const app = new Workbench(workspace, { run: false, decide: false, cancel: false, resume: false });
  async function deliver(key: string, ratioMetric?: RatioMetric) {
    reports.set(submissionId(key), {
      score: reports.size,
      ...(ratioMetric !== undefined && { ratioMetric }),
    });
    const { runId } = await workspace.write(writer => writer.submit('export', key));
    return handle(runId);
  }
  const first = { ...metric, samples: { 'private-a': 987654.321, 'private-b': 1 } };
  const baseline = await deliver('base', first);
  const winner = await deliver('reordered', {
    ...metric,
    samples: { 'private-b': 2, 'private-a': 3 },
  });
  const others = [
    await deliver('other-samples', { ...metric, samples: { 'private-a': 2, other: 4 } }),
    await deliver('other-key', { ...first, key: 'cost' }),
    await deliver('other-unit', { ...first, unit: 's' }),
    await deliver('other-direction', { ...first, direction: 'maximize' }),
    await deliver('invalid', { ...metric, samples: { 'private-a': 0 } }),
    await deliver('null', null as unknown as RatioMetric),
  ];
  await deliver('without-samples');
  const unpaired = await deliver('also-without-samples');
  const { runs } = await app.dashboard();
  expect(runs.every(run => run.delivery === 'delivered')).toBe(true);
  expect(JSON.stringify(runs)).not.toMatch(/private-|987654\.321/);
  const view = { ...baseView, groupBy: ['workflow'], bestPerTask: true };
  const { rows } = query(runs, view);
  expect(rows.map(row => row.id).sort()).toEqual([winner, unpaired, ...others].sort());
  const ranked = rows.filter(row => row.best).map(row => row.id);
  expect(ranked.sort()).toEqual([winner, unpaired].sort());
  expect((await app.compare(baseline, winner)).paired).toBeDefined();
  for (const id of others) {
    expect((await app.compare(baseline, id)).unmatched).toBe(true);
  }
}, 45000);

it('keeps native delivery, comparison and lineage distinct from recorded observations', () => {
  const first = sample('one');
  delete first.match;
  const runs = new RecordedRuns([
    first,
    { ...first, key: 'two', workflow: 'other' },
    { ...first, key: 'three' },
  ]);
  const [a, b, c] = runs.summaries as [RunSummary, RunSummary, RunSummary];
  const local: RunSummary = {
    id: 'a'.repeat(24),
    title: 'native',
    phase: 'verified',
    iteration: 1,
  };
  expect(pair([local, a])).toBeUndefined();
  expect(pair([local, a, b, c], a.id)).toEqual({ left: c.id, right: a.id });
  expect(pair([local, a, b, c], a.id, local.id)).toBeUndefined();
  const all = [local, a, b, c];
  expect(filterRuns(all, { status: 'recorded', query: '' })).toEqual([a, b, c]);
  const view = { ...baseView, groupBy: ['usage.rounds'] };
  expect(families(all, view).map(family => family.rows.length)).toEqual([1, 3]);
  expect(
    overview(
      {
        runs: all,
        access: 'read',
        single: false,
        presets: [],
        grants: { run: false, decide: false, cancel: false, resume: false },
      },
      view,
    ),
  ).toMatchObject({ total: 1, delivered: 1 });
});
