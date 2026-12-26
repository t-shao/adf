import { Command, MemorySaver } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import {
  type BugTriageOperations,
  createBugTriageGraph,
  previewBugTriage,
} from '../src/workflow/bug-triage.js';
import { previewCompilerOpt } from '../src/workflow/compiler-opt.js';

const config = { configurable: { thread_id: 'inspection-test', checkpoint_ns: '' } };
const gate = {
  id: '539e3c8bedb0be56abcc81a8716c6350',
  value: { id: '["adf-bug-triage/v1","inspection-test","review",0]', diagnosis: 'diagnosis' },
};

// Real in-memory head and pending write from 503337a (before named branches).
// LangGraph derives the pending task ID from this checkpoint ID.
async function pendingReview() {
  const saver = new MemorySaver();
  const saved = await saver.put(
    config,
    {
      v: 4,
      id: '1eea838b-4cc8-6005-8002-1bbe8def908d',
      ts: '2024-01-01T00:00:00.000Z',
      channel_values: {
        runId: 'inspection-test',
        source: 'case',
        maxIterations: 2,
        reproduction: 'reproduced',
        diagnosis: 'diagnosis',
        iteration: 0,
        __pregel_tasks: [],
        'branch:to:review': 'diagnose',
      },
      channel_versions: {
        __start__: 2,
        runId: 2,
        source: 2,
        maxIterations: 2,
        'branch:to:reproduce': 3,
        reproduction: 3,
        iteration: 3,
        'branch:to:diagnose': 4,
        diagnosis: 4,
        'branch:to:review': 4,
      },
      versions_seen: {
        __input__: {},
        __start__: { __start__: 1 },
        reproduce: { 'branch:to:reproduce': 2 },
        diagnose: { 'branch:to:diagnose': 3 },
      },
    },
    { source: 'loop', step: 2, parents: {} },
  );
  await saver.putWrites(saved, [['__interrupt__', [gate]]], '64fe5bf9-7f62-5929-9bcf-eaad341b2016');
  return saver;
}

it('inspects a pre-label review without changing its pending interrupt or replaying prior work', async () => {
  const saver = await pendingReview();
  const operations: BugTriageOperations = {
    reproduce: vi.fn(),
    diagnose: vi.fn(),
    fix: vi.fn(async () => 'replacement'),
    verify: async () => 'pass',
  };
  const graph = createBugTriageGraph(operations, saver);
  const preview = await previewBugTriage();
  expect(preview.edges).toEqual((await graph.getGraphAsync()).edges);
  expect(preview.edges).toContainEqual({
    source: 'review',
    target: 'fix',
    conditional: true,
    data: 'approved',
  });
  expect(operations.fix).not.toHaveBeenCalled();
  const pending = await graph.getState(config);
  expect(pending.next).toEqual(['review']);
  expect(pending.tasks[0]?.interrupts).toEqual([gate]);

  const result = await graph.invoke(
    new Command({ resume: { ...gate.value, decision: 'approve' } }),
    config,
  );
  expect(result.outcome).toBe('verified');
  expect(result.candidate).toBe('replacement');
  expect(operations.reproduce).not.toHaveBeenCalled();
  expect(operations.diagnose).not.toHaveBeenCalled();
  expect(operations.fix).toHaveBeenCalledExactlyOnceWith({
    key: '["adf-bug-triage/v1","inspection-test","fix",1]',
    iteration: 1,
    diagnosis: 'diagnosis',
    reproduction: 'reproduced',
  });
  expect((await graph.getState(config)).next).toEqual([]);
});

it('names the three distinct compiler selection exits on the native preview', async () => {
  const graph = await previewCompilerOpt();
  const branches = graph.edges.filter(edge => edge.source === 'select' && edge.conditional);
  expect(branches).toHaveLength(3);
  expect(Object.fromEntries(branches.map(edge => [edge.data, edge.target]))).toEqual({
    no_winner: '__end__',
    next_round: 'generate',
    deliver_winner: 'consume',
  });
});
