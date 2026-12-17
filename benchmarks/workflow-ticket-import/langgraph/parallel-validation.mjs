import assert from 'node:assert/strict';
import { Annotation, END, Send, START, StateGraph } from '@langchain/langgraph';

const State = Annotation.Root({
  batch: Annotation(),
  jobs: Annotation(),
  full: Annotation(),
  guards: Annotation({
    default: () => ({}),
    reducer: (a, b) => {
      for (const id of Object.keys(b)) assert(!Object.hasOwn(a, id), 'duplicate cohort result');
      return { ...a, ...b };
    },
  }),
  summary: Annotation(),
  outcome: Annotation(),
});

export function partitionTickets({ records, expected, candidate }) {
  const group = (name, predicate) => {
    const subset = records.filter((r) => predicate(r.id));
    const ids = new Set(subset.map((r) => r.id));
    const filter = (obj) => Object.fromEntries(Object.entries(obj).filter(([id]) => ids.has(id)));
    return {
      name,
      records: subset,
      expected: {
        required: filter(expected.required),
        recoverable: filter(expected.recoverable),
      },
      candidate: {
        delivered: candidate.delivered.filter((r) => ids.has(r.id)),
        quarantined: candidate.quarantined.filter((r) => ids.has(r.id)),
      },
    };
  };
  return [
    group('required', (id) => Object.hasOwn(expected.required, id)),
    group(
      'recoverable',
      (id) => !Object.hasOwn(expected.required, id) && Object.hasOwn(expected.recoverable, id),
    ),
    group(
      'quarantine',
      (id) => !Object.hasOwn(expected.required, id) && !Object.hasOwn(expected.recoverable, id),
    ),
  ].filter((job) => job.records.length > 0);
}

export function collectGuardResults(jobs, guards) {
  const expected = jobs.map((x) => x.name).sort();
  assert.deepEqual(Object.keys(guards).sort(), expected, 'incomplete or unexpected cohort set');
  return Object.fromEntries(expected.map((key) => [key, guards[key].hardGatePassed === true]));
}

/** Invoke the pinned native graph without allowing a known incomplete schedule. */
export async function validateTickets(graph, batch, config = {}) {
  if (config.maxConcurrency === 1) {
    throw new Error('LangGraph JS 1.8.1 does not support Send fan-out with maxConcurrency: 1');
  }
  const result = await graph.invoke({ batch }, config);
  assert(result?.outcome, 'validation barrier did not publish an outcome');
  return result.outcome;
}

/**
 * Full batch detects unknown/missing/duplicate records; independent cohort verification
 * is additive. Native Send and all-of edges, not this code, advance the graph.
 */
export function validationGraph(verify, observe = () => {}, beforeShard = async () => {}) {
  return new StateGraph(State)
    .addNode('fullCheck', async (s) => {
      observe('full:start');
      const full = await verify(s.batch);
      observe('full:done');
      return { full };
    })
    .addNode('partition', (s) => ({ jobs: partitionTickets(s.batch) }))
    .addNode('guard', async (job) => {
      observe(`guard:${job.name}:start`);
      await beforeShard(job);
      const result = await verify(job);
      observe(`guard:${job.name}:done`);
      return { guards: { [job.name]: result } };
    })
    .addNode('collect', (s) => {
      const summary = collectGuardResults(s.jobs, s.guards);
      observe('collect');
      return { summary };
    })
    .addNode('finalize', (s) => {
      assert(s.full && s.summary, 'both validation arms required');
      observe('barrier');
      const passed = s.full.hardGatePassed && Object.values(s.summary).every(Boolean);
      const measured =
        !passed && s.full.hardGatePassed
          ? {
              hardGatePassed: false,
              metrics: {},
              failureCategory: 'correctness_failed',
              summary: 'cohort verification failed',
            }
          : s.full;
      return {
        outcome: { measured, validation: { full: s.full.hardGatePassed, cohorts: s.summary } },
      };
    })
    .addEdge(START, 'partition')
    .addConditionalEdges(
      'partition',
      (s) => [
        'fullCheck',
        ...(s.jobs.length ? s.jobs.map((job) => new Send('guard', job)) : ['collect']),
      ],
      ['fullCheck', 'guard', 'collect'],
    )
    .addEdge('guard', 'collect')
    .addEdge(['fullCheck', 'collect'], 'finalize')
    .addEdge('finalize', END)
    .compile();
}
