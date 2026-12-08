import { describe, expect, test } from 'vitest';
import { sddTemplate } from '../../../fixtures/scenarios/benchmarks.js';
import { digestVectors } from '../../../fixtures/scenarios/digest-vectors.js';
import { Driver } from '../../../fixtures/scenarios/driver.js';
import {
  artifact,
  bundle,
  edge,
  exec,
  envelope as makeEnvelope,
  graph as makeGraph,
  now,
  textPort,
} from '../../../fixtures/templates/kernel.js';
import { sha256 } from '../src/digest.js';
import type { CompiledEnvelope, KernelEvent, Signal } from '../src/index.js';
import {
  advance,
  applyEvents,
  canonicalJson,
  computeBindingDigest,
  computeBundleDigest,
  computeCanonicalDigest,
  computeEnvelopeDigest,
  computeGraphDigest,
} from '../src/index.js';

describe('T-17: replay and canonical digest golden vectors', () => {
  test.each(digestVectors.map((vector, i) => [i, vector] as const))(
    'canonical UTF-8 SHA-256 vector %i',
    (_i, vector) => {
      expect(canonicalJson(vector.value)).toBe(vector.canonical);
      expect(computeCanonicalDigest(vector.value)).toBe(vector.sha256);
    },
  );
  test('standard SHA-256 empty and abc messages', () => {
    expect(sha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  test.each([
    NaN,
    Infinity,
    -Infinity,
    1n,
    () => {},
    Symbol('x'),
    undefined,
    [undefined],
    Array(1),
    { bad: NaN },
    { bad: 1n },
    { bad: Symbol('x') },
    { bad: () => {} },
    new Map(),
  ])('reject non-JSON value %s', value => {
    expect(() => computeCanonicalDigest(value)).toThrow(TypeError);
  });
  test('reject cycles; omit undefined object fields; retain nested digest fields', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalJson(circular)).toThrow(TypeError);
    expect(canonicalJson({ z: undefined, a: -0 })).toBe('{"a":0}');
    const testBundle = bundle(
      makeGraph(
        'hash',
        { A: exec({}, { config: { bundleDigest: 'nested', sourceMap: 'nested' } }) },
        [edge('A', 'ok', 'done', true)],
      ),
    );
    expect(computeBundleDigest({ ...testBundle, sourceMap: { ignored: true } })).toBe(
      testBundle.bundleDigest,
    );
    const changed = {
      ...testBundle,
      graphs: {
        ...testBundle.graphs,
        [testBundle.entry]: { ...testBundle.graphs[testBundle.entry]!, id: 'changed' },
      },
    };
    expect(computeBundleDigest(changed)).not.toBe(testBundle.bundleDigest);
    const graph = testBundle.graphs[testBundle.entry]!;
    expect(
      computeGraphDigest({
        ...graph,
        nodes: { A: exec({}, { config: { bundleDigest: 'different', sourceMap: 'nested' } }) },
      }),
    ).not.toBe(testBundle.entry);
    const envelope: CompiledEnvelope = {
      plugin: { id: 'test', version: 1 },
      inputs: [],
      payload: { envelopeDigest: 'nested' },
      envelopeDigest: 'self',
    };
    const another = { ...envelope, envelopeDigest: 'new-self' };
    expect(computeEnvelopeDigest(envelope)).toBe(computeEnvelopeDigest(another));
    expect(
      computeEnvelopeDigest({ ...envelope, payload: { envelopeDigest: 'different' } }),
    ).not.toBe(computeEnvelopeDigest(envelope));
    const bindings = [
      { consumerPort: 'z', ref: artifact('z') },
      { consumerPort: 'a', ref: artifact('a') },
    ];
    expect(computeBindingDigest(bindings)).toBe(computeBindingDigest([...bindings].reverse()));
    expect(computeBindingDigest(bindings, { id: 'check', version: 1, digest: 'd' })).not.toBe(
      computeBindingDigest(bindings),
    );
  });
  test('full projection and next batch byte equality across gate, abort, stop, retry, fork', () => {
    const template = sddTemplate(3);
    const driver = new Driver(template.bundle, template.entryArtifacts, 'replay');
    const batches: KernelEvent[][] = [];
    const capture = () => {
      batches.push([...driver.last.events]);
      expect(applyEvents(null, driver.events)).toStrictEqual(driver.facts);
      const persisted = JSON.parse(JSON.stringify(driver.events)) as KernelEvent[];
      expect(persisted).toStrictEqual(driver.events);
      expect(applyEvents(null, persisted)).toStrictEqual(driver.facts);
    };
    capture();
    driver.produce('design', 'D1');
    capture();
    const gate = driver.decision('pass');
    capture();
    const attempt = driver.compile();
    capture();
    const outer = Object.values(driver.facts.loopActivations).find(loop => loop.nodeId === 'sdd')!;
    const signal: Signal = {
      id: 'abort',
      kind: 'FlowRequested',
      action: 'abort_iteration',
      actorId: 'tester',
      expectedIterationFrameId: outer.iterations[0]!.frameInstanceId,
      feedbackRef: artifact('abort'),
    };
    driver.signal(signal);
    capture();
    driver.signal({
      id: 'stopped',
      kind: 'AttemptReported',
      state: 'stopped',
      attemptId: attempt.id,
    });
    capture();
    const design = driver.attempt('design');
    driver.signal({
      id: 'compile-failed',
      kind: 'AttemptReported',
      state: 'compile_failed',
      attemptId: design.id,
      error: 'retry',
    });
    capture();
    driver.signal({
      id: 'retry',
      kind: 'FlowRequested',
      action: 'retry_step',
      targetActivationId: design.activationId,
      failedAttemptId: design.id,
      actorId: 'tester',
    });
    capture();
    driver.produce('design', 'D2');
    capture();
    const fork = driver.fork(template.bundle, 'design', 'fork-replay');
    expect(fork.outcome.accepted).toBe(true);
    const forkedDriver = Driver.restore(fork);
    forkedDriver.decision('pass');
    forkedDriver.compile();
    driver.decision('reject', artifact('feedback-2'));
    capture();
    driver.signal(gate);
    expect(driver.last.events).toHaveLength(0);
    // The stream, ID watermark and deterministic next batch all agree after JSON persistence.
    const copy = applyEvents(null, JSON.parse(JSON.stringify(driver.events)));
    expect(copy).toStrictEqual(driver.facts);
    const next: Signal = {
      kind: 'AttemptReported',
      id: 'compiled',
      state: 'compiled',
      attemptId: driver.attempt().id,
      compiledContext: makeEnvelope(driver.attempt()),
    };
    const lhs = advance(driver.facts, next, now);
    const rhs = advance(copy, next, now);
    expect(lhs).toStrictEqual(rhs);
    expect(JSON.stringify(lhs)).toBe(JSON.stringify(rhs));
    const ids = lhs.intents.map(intent => Number(intent.id.split(':').at(-1)));
    expect(
      ids.every(
        sequenceNumber =>
          sequenceNumber > driver.facts.idSeq && sequenceNumber <= lhs.events.at(-1)!.idSeqAfter,
      ),
    ).toBe(true);
    expect(batches.length).toBeGreaterThan(8);
    expect(driver.events.map(event => event.eventSeq)).toEqual(driver.events.map((_, i) => i + 1));
    // The initial frame, activations, loops, attempts and intent reservations
    // advance the ID cursor before their owning event. Transitions without a
    // new ID retain the exact previous watermark, even across an abort.
    const expectedWatermarks = [
      1,
      1,
      2,
      3,
      3,
      4,
      4,
      5,
      7,
      7, // init through first compile intent
      8,
      8,
      8,
      9,
      10,
      12, // design succeeds, checkpoint and gate
      12,
      12,
      13,
      14,
      15,
      15,
      16,
      16,
      17,
      19,
      19, // gate pass and inner loop
      19,
      20, // waiting_write_lock then start
      21,
      21,
      21,
      21,
      21,
      21,
      21,
      21,
      22,
      22,
      23,
      25,
      25, // abort and next iteration
      25,
      25,
      27,
      27, // stopped, compile_failed, retry attempt and intent
      28,
      28,
      28,
      29,
      30,
      32, // retry compiles, design succeeds, opens gate
      32,
      32,
      33,
      33,
      33,
      34,
      34,
      35,
      37,
      37, // reject and next iteration
    ];
    expect(driver.events.map(event => event.idSeqAfter)).toStrictEqual(expectedWatermarks);
    for (const [index, watermark] of expectedWatermarks.entries()) {
      expect(applyEvents(null, driver.events.slice(0, index + 1)).idSeq).toBe(watermark);
    }
    // Fork's initial event reserves two active frame IDs, two completed/active
    // activation IDs and the active outer loop ID before continuing.
    expect(forkedDriver.events.map(event => event.idSeqAfter)).toStrictEqual([
      5, 6, 8, 8, 8, 9, 10, 11, 11, 12, 12, 13, 15, 15, 15, 16,
    ]);
    expect(applyEvents(null, JSON.parse(JSON.stringify(forkedDriver.events)))).toStrictEqual(
      forkedDriver.facts,
    );
    expect(lhs.events.map(event => event.idSeqAfter)).toStrictEqual([38]);
    expect(lhs.intents.map(intent => intent.id)).toStrictEqual(['replay:intent:38']);
  });
  test('all invalid compiled envelopes, output keys and lineage are rejected without ID consumption', () => {
    const graph = makeGraph(
      'validation',
      {
        A: exec({ a: textPort, b: textPort }),
        B: exec(
          {},
          {
            inputs: {
              a: { ...textPort, required: true, lineageMatch: ['b'] },
              b: { ...textPort, required: true },
            },
          },
        ),
      },
      [edge('A', 'ok', 'B'), edge('B', 'ok', 'done', true)],
    );
    const driver = new Driver(bundle(graph));
    const attempt = driver.attempt();
    const envelope = makeEnvelope(attempt);
    for (const bad of [
      { ...envelope, envelopeDigest: 'wrong' },
      { ...envelope, plugin: { id: 'wrong', version: 1 } },
      { ...envelope, inputs: [{ consumerPort: 'incorrect', ref: artifact('x') }] },
    ]) {
      const before = driver.facts;
      expect(
        driver.signal({
          kind: 'AttemptReported',
          id: 'bad',
          state: 'compiled',
          attemptId: attempt.id,
          compiledContext: bad,
        }).outcome,
      ).toMatchObject({ accepted: false, code: 'invalid_compiled_context' });
      expect(driver.facts).toBe(before);
    }
    driver.compile();
    for (const outputs of [
      {},
      { a: artifact('A', attempt.id) },
      { a: artifact('A', attempt.id), b: artifact('B', null) },
    ]) {
      const before = driver.facts;
      expect(
        driver.signal({
          kind: 'AttemptReported',
          id: 'bad',
          state: 'succeeded',
          attemptId: attempt.id,
          outcome: 'ok',
          outputs,
        }).outcome.accepted,
      ).toBe(false);
      expect(driver.facts).toBe(before);
    }
    driver.success({ a: artifact('A', attempt.id), b: artifact('B', attempt.id) });
    expect(driver.last.waitingReasons).toMatchObject([
      { code: 'lineage_mismatch', nodeId: 'B', blockingPort: 'a' },
    ]);
    expect(driver.last.intents).toEqual([]);
  });
});
