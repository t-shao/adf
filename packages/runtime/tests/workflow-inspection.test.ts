import {
  Annotation,
  Command,
  END,
  interrupt,
  MemorySaver,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { stepMetadata } from '../src/workflow/inspection.js';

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
  const operations = {
    reproduce: vi.fn(() => 'reproduced'),
    diagnose: vi.fn(() => 'diagnosis'),
    fix: vi.fn(
      async (_input: { key: string; iteration: number; diagnosis: string; reproduction: string }) =>
        'replacement',
    ),
  };
  const state = Annotation.Root({
    runId: Annotation<string>(),
    source: Annotation<string>(),
    maxIterations: Annotation<number>(),
    reproduction: Annotation<string>(),
    diagnosis: Annotation<string>(),
    iteration: Annotation<number>(),
    candidate: Annotation<string>(),
    outcome: Annotation<string>(),
  });
  const step = stepMetadata<typeof state.State>();
  const definition = new StateGraph(state)
    .addNode(
      'reproduce',
      () => ({ reproduction: operations.reproduce(), iteration: 0 }),
      step({ worker: 'reproduce' }, ['source'], ['reproduction', 'iteration']),
    )
    .addNode(
      'diagnose',
      () => ({ diagnosis: operations.diagnose() }),
      step({ worker: 'diagnose' }, ['reproduction'], ['diagnosis']),
    )
    .addNode(
      'review',
      ({ runId, diagnosis }) => {
        const id = JSON.stringify(['adf-bug-triage/v1', runId, 'review', 0]);
        const answer = interrupt({ id, diagnosis });
        return { outcome: answer.decision };
      },
      step('interrupt', ['runId', 'diagnosis'], ['outcome']),
    )
    .addNode(
      'fix',
      async ({ runId, iteration, diagnosis, reproduction }) => {
        const key = JSON.stringify(['adf-bug-triage/v1', runId, 'fix', iteration + 1]);
        const candidate = await operations.fix({
          key,
          iteration: iteration + 1,
          diagnosis,
          reproduction,
        });
        return { candidate, outcome: 'verified' };
      },
      step(
        { worker: 'fix' },
        ['runId', 'iteration', 'diagnosis', 'reproduction'],
        ['candidate', 'outcome'],
      ),
    )
    .addEdge(START, 'reproduce')
    .addEdge('reproduce', 'diagnose')
    .addEdge('diagnose', 'review')
    .addConditionalEdges(
      'review',
      ({ outcome }) => (outcome === 'approve' ? 'approved' : 'stopped'),
      {
        approved: 'fix',
        stopped: END,
      },
    )
    .addEdge('fix', END);
  const graph = definition.compile({ checkpointer: saver });
  const preview = await definition.compile().getGraphAsync();
  expect(preview.nodes.review?.metadata).toEqual({
    adfStep: { kind: 'interrupt', reads: ['runId', 'diagnosis'], writes: ['outcome'] },
  });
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

it('exposes named exits and public channel metadata without executing the graph', async () => {
  const state = Annotation.Root({ choice: Annotation<string>(), result: Annotation<string>() });
  const step = stepMetadata<typeof state.State>();
  const generate = vi.fn(() => ({ choice: 'deliver_winner' }));
  const graph = await new StateGraph(state)
    .addNode('generate', generate, step({ worker: 'author' }, [], ['choice']))
    .addNode('select', () => ({}), step('state', ['choice'], []))
    .addNode('consume', ({ choice }) => ({ result: choice }), step('state', ['choice'], ['result']))
    .addEdge(START, 'generate')
    .addEdge('generate', 'select')
    .addConditionalEdges('select', ({ choice }) => choice, {
      no_winner: END,
      next_round: 'generate',
      deliver_winner: 'consume',
    })
    .addEdge('consume', END)
    .compile()
    .getGraphAsync();
  expect(generate).not.toHaveBeenCalled();
  expect(graph.nodes.generate?.metadata).toEqual({
    adfStep: { kind: 'worker', role: 'author', reads: [], writes: ['choice'] },
  });
  expect(graph.nodes.select?.metadata).toEqual({
    adfStep: { kind: 'state', reads: ['choice'], writes: [] },
  });
  const branches = graph.edges.filter(edge => edge.source === 'select' && edge.conditional);
  expect(branches).toHaveLength(3);
  expect(Object.fromEntries(branches.map(edge => [edge.data, edge.target]))).toEqual({
    no_winner: '__end__',
    next_round: 'generate',
    deliver_winner: 'consume',
  });
});
