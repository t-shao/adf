import assert from 'node:assert/strict';
import {
  collectGuardResults,
  partitionTickets,
  validateTickets,
  validationGraph,
} from './parallel-validation.mjs';

assert.equal(process.env.LANGSMITH_TRACING, 'false');
assert.equal(process.env.LANGCHAIN_TRACING_V2, 'false');
const a = { id: 'A', title: 'Print invoice' };
const c = { id: 'C', summary: 'Schedule pickup' };
const d = { id: 'D' };
const batch = {
  records: [a, c, d],
  expected: { required: { A: a.title }, recoverable: { C: c.summary } },
  candidate: { delivered: [a, { id: 'C', title: c.summary }], quarantined: [d] },
};
const stats = (input) => ({
  hardGatePassed: true,
  metrics: { delivered_count: input.candidate.delivered.length },
});
const limitEvents = [];
const limited = validationGraph(
  async (input) => stats(input),
  (event) => limitEvents.push(event),
);
await assert.rejects(validateTickets(limited, batch, { maxConcurrency: 1 }), /Send fan-out/);
assert.deepEqual(limitEvents, []);
const limitedOutcome = await validateTickets(limited, batch, { maxConcurrency: 2 });
assert.equal(limitedOutcome.measured.hardGatePassed, true);
assert.deepEqual(Object.keys(limitedOutcome.validation.cohorts).sort(), [
  'quarantine',
  'recoverable',
  'required',
]);
assert.equal(limitEvents.filter((event) => event === 'barrier').length, 1);

const release = Promise.withResolvers();
const pending = Promise.withResolvers();
const heldEvents = [];
const readyEvents = [
  'full:done',
  'guard:quarantine:start',
  'guard:required:done',
  'guard:recoverable:done',
];
const held = validationGraph(
  async (input) => stats(input),
  (event) => {
    heldEvents.push(event);
    if (readyEvents.every((x) => heldEvents.includes(x))) pending.resolve();
  },
  async (job) => {
    if (job.name === 'quarantine') await release.promise;
  },
);
const invocation = held.invoke({ batch });
const timeout = setTimeout(
  () => pending.reject(Error('did not reach expected waiting point')),
  5_000,
);
let eventsBeforeRelease;
try {
  await Promise.race([
    pending.promise,
    invocation.then(() => {
      throw Error('published before required cohort completed');
    }),
  ]);
  eventsBeforeRelease = heldEvents.slice();
  assert(!eventsBeforeRelease.includes('collect'));
  assert(!eventsBeforeRelease.includes('barrier'));
} finally {
  clearTimeout(timeout);
  release.resolve();
}
const result = await invocation;
assert.deepEqual(result.outcome, {
  measured: stats(batch),
  validation: { full: true, cohorts: { required: true, recoverable: true, quarantine: true } },
});
assert.equal(heldEvents.filter((x) => x === 'barrier').length, 1);
assert(heldEvents.indexOf('guard:quarantine:done') < heldEvents.indexOf('collect'));
assert(heldEvents.indexOf('collect') < heldEvents.indexOf('barrier'));

const hardEvents = [];
const guardFails = validationGraph(
  async (input) =>
    input.name === 'quarantine' ? { hardGatePassed: false, metrics: {} } : stats(input),
  (e) => hardEvents.push(e),
);
const rejected = (await guardFails.invoke({ batch })).outcome;
assert.equal(rejected.validation.full, true);
assert.equal(rejected.validation.cohorts.quarantine, false);
assert.equal(rejected.measured.hardGatePassed, false);
assert.deepEqual(rejected.measured.metrics, {});
assert.equal(hardEvents.filter((x) => x === 'barrier').length, 1);

const crashEvents = [];
const crashes = validationGraph(
  async (input) => stats(input),
  (e) => crashEvents.push(e),
  async (job) => {
    if (job.name === 'quarantine') throw Error('trusted test fault');
  },
);
await assert.rejects(crashes.invoke({ batch }), /trusted test fault/);
assert(!crashEvents.includes('collect'));
assert(!crashEvents.includes('barrier'));
assert.throws(
  () =>
    collectGuardResults(partitionTickets(batch), {
      required: stats(batch),
      recoverable: stats(batch),
    }),
  /incomplete or unexpected cohort set/,
);
const emptyEvents = [];
const empty = {
  records: [],
  expected: { required: {}, recoverable: {} },
  candidate: { delivered: [], quarantined: [] },
};
const emptyResult = await validationGraph(
  async (input) => stats(input),
  (e) => emptyEvents.push(e),
).invoke({ batch: empty });
assert.deepEqual(emptyResult.outcome.validation.cohorts, {});
assert.deepEqual(
  emptyEvents.filter((x) => x.startsWith('guard:')),
  [],
);
assert.equal(emptyEvents.filter((x) => x === 'barrier').length, 1);

console.log(
  JSON.stringify(
    {
      validation:
        'deterministic barrier/fault controls use instrumented verifier stub; end-to-end uses original ADF verifier',
      held: { beforeRelease: eventsBeforeRelease, complete: heldEvents, exactlyOneBarrier: true },
      failedGuard: { outcome: rejected, events: hardEvents },
      throwingGuard: { collected: false, finalized: false, events: crashEvents },
      missingGuardRejected: true,
      emptyExplicitlyCollects: true,
    },
    null,
    2,
  ),
);
