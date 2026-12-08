import { describe, expect, test } from 'vitest';
import { sddTemplate, searchTemplate } from '../../../fixtures/scenarios/benchmarks.js';
import { Driver } from '../../../fixtures/scenarios/driver.js';
import {
  artifact,
  bundle,
  edge,
  exec,
  envelope as makeEnvelope,
  graph as makeGraph,
  now,
  report,
  textPort,
} from '../../../fixtures/templates/kernel.js';
import type {
  ArtifactRef,
  Attempt,
  CallNode,
  CompiledEnvelope,
  EvalGateSpec,
  EvaluationReportPayload,
  GraphDef,
  InitForkInput,
  InitRunInput,
  InputSpec,
  KernelEvent,
  LoopNode,
  Signal,
  WorkflowBundle,
} from '../src/index.js';
import {
  advance,
  applyEvents,
  computeBundleDigest,
  computeCanonicalDigest,
  computeEnvelopeDigest,
  computeGraphDigest,
  evaluateEvalGate,
  initFork,
  initRun,
  normalizeJsonValue,
  projectWaitingReasons,
  validateBundle,
  validCompiledEnvelope,
} from '../src/index.js';

function persisted(driver: Driver) {
  const serialized = JSON.parse(JSON.stringify(driver.events)) as KernelEvent[];
  expect(serialized).toStrictEqual(driver.events);
  expect(applyEvents(null, serialized)).toStrictEqual(driver.facts);
}

function rejectSignal(driver: Driver, signal: Signal, code: string) {
  const before = driver.facts;
  const result = driver.signal(signal);
  expect(result.outcome).toMatchObject({ accepted: false, code });
  expect(result.events).toStrictEqual([]);
  expect(result.intents).toStrictEqual([]);
  expect(driver.facts).toBe(before);
  expect(driver.facts.idSeq).toBe(before.idSeq);
}

function completedGenerator(driver: Driver) {
  const generator = driver.compile(driver.attempt('G'));
  if (generator.status !== 'running') {
    throw new Error('Expected running generator');
  }
  const candidate = artifact('candidate', generator.id);
  driver.success({ candidate }, 'ok', generator);
  return { generator, candidate };
}

function evaluation(
  driver: Driver,
  generator: Attempt,
  candidate: ArtifactRef,
  patch: Partial<EvaluationReportPayload> = {},
) {
  const evaluator = driver.compile(driver.attempt('E'));
  const ref = report('report', candidate, generator, evaluator, 1, true, patch);
  driver.success({ report: ref }, 'ok', evaluator);
  return { evaluator, ref };
}

describe('Verifier B1 and evaluator attribution', () => {
  test.each([
    'generatorDigest',
    'evaluatorDigest',
    'evaluatorId',
    'evaluatorVersion',
    'valid',
  ] as const)(
    'same graph_outcome checkpoint and same bundle preserve evaluation result: %s',
    mismatch => {
      const template = searchTemplate({ budget: 1, scope: 'repository' });
      const source = new Driver(template.bundle, {}, 'source');
      const { generator, candidate } = completedGenerator(source);
      const evaluator = source.compile(source.attempt('E'));
      if (evaluator.status !== 'running') {
        throw new Error('Expected running evaluator');
      }
      const attribution = {
        ...evaluator.runner,
        envelopeDigest: evaluator.compiledContext.envelopeDigest,
      };
      const patch: Partial<EvaluationReportPayload> =
        mismatch === 'generatorDigest'
          ? { generatorEnvelopeDigest: 'wrong' }
          : mismatch === 'evaluatorDigest'
            ? { evaluator: { ...attribution, envelopeDigest: 'wrong' } }
            : mismatch === 'evaluatorId'
              ? { evaluator: { ...attribution, id: 'wrong' } }
              : mismatch === 'evaluatorVersion'
                ? { evaluator: { ...attribution, version: attribution.version + 1 } }
                : {};
      const ref = report('report', candidate, generator, evaluator, 1, true, patch);
      source.success({ report: ref }, 'ok', evaluator);
      const expected = mismatch === 'valid' ? 'completed' : 'failed';
      expect(source.facts.status).toBe(expected);
      if (expected === 'failed') {
        expect(source.facts.terminationCode).toBe('eval_attribution_mismatch');
      }
      expect(source.facts.writeLocks).toStrictEqual({});
      expect(source.checkpoint('E').nextTarget.kind).toBe('graph_outcome');
      const fork = Driver.restore(source.fork(template.bundle, 'E', 'fork'));
      expect(fork.facts.status).toBe(expected);
      expect(fork.facts.terminationCode).toBe(source.facts.terminationCode);
      expect(fork.facts.attempts).toStrictEqual({});
      expect(fork.facts.writeLocks).toStrictEqual({});
      expect(fork.last.intents).toStrictEqual([]);
      expect(fork.facts.inheritedAttemptAttributions).toStrictEqual({
        [generator.id]: {
          runner: generator.runner,
          envelopeDigest: generator.compiledContext.envelopeDigest,
        },
        [evaluator.id]: {
          runner: evaluator.runner,
          envelopeDigest: evaluator.compiledContext.envelopeDigest,
        },
      });
      if (expected === 'completed') {
        expect(fork.outputs()).toStrictEqual(source.outputs());
      } else {
        expect(Object.values(fork.facts.loopActivations)[0]!.candidates).toStrictEqual([]);
      }
      persisted(fork);
    },
  );

  test('Fork-of-Fork retains first-generation producer evidence and second-generation evaluator evidence', () => {
    const template = searchTemplate({ budget: 1 });
    const one = new Driver(template.bundle, {}, 'one');
    const { generator, candidate } = completedGenerator(one);
    const two = Driver.restore(one.fork(template.bundle, 'G', 'two'));
    const { evaluator } = evaluation(two, generator, candidate, {
      generatorEnvelopeDigest: 'wrong',
    });
    expect(two.facts.terminationCode).toBe('eval_attribution_mismatch');
    const three = Driver.restore(two.fork(template.bundle, 'E', 'three'));
    expect(three.facts.terminationCode).toBe('eval_attribution_mismatch');
    expect(Object.keys(three.facts.inheritedAttemptAttributions!).sort()).toEqual(
      [generator.id, evaluator.id].sort(),
    );
    expect(three.facts.attempts).toStrictEqual({});
    expect(three.facts.writeLocks).toStrictEqual({});
    expect(three.facts.baseline.forkOrigin?.ancestorRunIds).toStrictEqual(['one', 'two']);
    expect(two.fork(template.bundle, 'E', 'one').outcome).toMatchObject({
      accepted: false,
      code: 'invalid_fork_run_id',
    });
    persisted(three);
  });
});

describe('Verifier B2: static mapping shape', () => {
  function loopBundle(maps: unknown, continueOutcomes = ['again']): WorkflowBundle {
    const body = makeGraph('body', { work: exec() }, [edge('work', 'ok', 'again', true)], {
      again: { outputs: {} },
    });
    const node: LoopNode = {
      kind: 'loop',
      bodyGraphDigest: computeGraphDigest(body),
      inputMap: {},
      carry: {},
      budget: { maxIterations: 1 },
      continueOutcomes,
      stopOutcomes: continueOutcomes.length ? [] : ['again'],
      selection: {
        kind: 'last_or_early_exit',
        outputMaps: maps as Record<string, Record<string, string>>,
      },
    };
    const root = makeGraph('root', { loop: node }, [
      edge('loop', 'budget_exhausted', 'done', true),
      edge('loop', 'aborted_exhausted', 'done', true),
      ...(!continueOutcomes.length ? [edge('loop', 'again', 'done', true)] : []),
    ]);
    return bundle(root, body);
  }

  test.each([
    null,
    42,
    [],
    { budget_exhausted: null },
    { budget_exhausted: 42 },
    { budget_exhausted: [] },
  ])('reject malformed last_or_early_exit output maps (%j)', maps => {
    expect(validateBundle(loopBundle(maps)).valid).toBe(false);
  });
  test('check reserved output mapping even with no continuation outcomes', () => {
    expect(validateBundle(loopBundle({ again: {}, budget_exhausted: null }, [])).valid).toBe(false);
    expect(validateBundle(loopBundle({ again: null, budget_exhausted: {} }, [])).valid).toBe(false);
  });
  test('explicit empty map is valid and normal budget exhaustion completes', () => {
    const testBundle = loopBundle({ budget_exhausted: {} });
    expect(validateBundle(testBundle).valid).toBe(true);
    const driver = new Driver(testBundle);
    driver.success();
    expect(driver.facts.status).toBe('completed');
    expect(driver.outputs()).toStrictEqual({});
  });

  test('Call, graph and node mappings require plain objects', () => {
    const child = makeGraph('child', { work: exec() }, [edge('work', 'ok', 'done', true)]);
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(child),
      inputMap: {},
      outputMaps: { done: {} },
    };
    const root = makeGraph('root', { call }, [edge('call', 'done', 'done', true)]);
    const mutate = (patch: Record<string, unknown>) =>
      bundle({ ...root, nodes: { call: { ...call, ...patch } as CallNode } }, child);
    for (const patch of [
      { inputMap: null },
      { outputMaps: null },
      { outputMaps: { done: null } },
      { outputMaps: { done: [] } },
    ]) {
      expect(validateBundle(mutate(patch)).valid).toBe(false);
    }
    const graph = makeGraph('g', { work: exec() }, [edge('work', 'ok', 'done', true)]);
    for (const patch of [
      { inputs: null },
      { outcomes: { done: { outputs: null } } },
      { nodes: null },
    ]) {
      expect(validateBundle(bundle({ ...graph, ...patch } as unknown as GraphDef)).valid).toBe(
        false,
      );
    }
    for (const patch of [{ inputs: null }, { outputs: null }, { config: [] }]) {
      expect(
        validateBundle(
          bundle({
            ...graph,
            nodes: { work: { ...exec(), ...patch } as unknown as ReturnType<typeof exec> },
          }),
        ).valid,
      ).toBe(false);
    }
    expect(
      validateBundle({ ...bundle(graph), graphs: null } as unknown as WorkflowBundle).valid,
    ).toBe(false);
    const template = searchTemplate();
    const loop = template.root.nodes.search as LoopNode;
    for (const patch of [
      { inputMap: null },
      { carry: null },
      { carry: { incumbent: null } },
      { carry: { incumbent: 42 } },
    ]) {
      expect(
        validateBundle(
          bundle(
            { ...template.root, nodes: { search: { ...loop, ...patch } as LoopNode } },
            template.body,
          ),
        ).valid,
      ).toBe(false);
    }
  });
});

describe('Verifier B3: normalized external JSON data', () => {
  const dirty = { threshold: -0, unused: undefined, nested: [{ zero: -0, unused: undefined }] };
  const clean = { threshold: 0, nested: [{ zero: 0 }] };
  const graphDef = makeGraph(
    'normalize',
    {
      A: exec(
        { out: textPort },
        { config: dirty, inputs: { seed: { ...textPort, required: true } } },
      ),
      B: exec(),
    },
    [edge('A', 'ok', 'B'), edge('B', 'ok', 'done', true)],
    { done: { outputs: {} } },
    { seed: textPort },
  );
  const validBundle = { ...bundle(graphDef), sourceMap: dirty };
  const init: InitRunInput = {
    runId: 'json',
    bundle: validBundle,
    runMode: 'debug',
    parameters: dirty,
    entryArtifacts: { seed: artifact('seed', null, { meta: dirty }) },
  };

  test('normalizer preserves digest, drops undefined object fields and normalizes signed zero', () => {
    expect(normalizeJsonValue(dirty)).toStrictEqual(clean);
    expect(computeCanonicalDigest(dirty)).toBe(computeCanonicalDigest(clean));
    expect(Object.is(dirty.threshold, -0)).toBe(true);
    expect(Object.hasOwn(dirty, 'unused')).toBe(true);
    for (const invalid of [
      NaN,
      Infinity,
      -Infinity,
      1n,
      () => {},
      Symbol(),
      [undefined],
      Array(1),
      new Map(),
      { nested: 1n },
    ]) {
      expect(() => normalizeJsonValue(invalid)).toThrow(TypeError);
    }
    const nullPrototype = Object.assign(Object.create(null), dirty);
    expect(normalizeJsonValue(nullPrototype)).toStrictEqual(clean);
  });

  test('sourceMap is validated in JSON domain and still excluded from bundle digest', () => {
    const bad = { ...validBundle, sourceMap: { invalid: 1n } };
    expect(computeBundleDigest(bad)).toBe(validBundle.bundleDigest);
    expect(validateBundle(bad).valid).toBe(false);
    expect(initRun({ ...init, bundle: bad }, now)).toMatchObject({
      outcome: { accepted: false },
      events: [],
      intents: [],
    });
    expect(initRun({ ...init, parameters: { bad: 1n } }, now)).toMatchObject({
      outcome: { accepted: false },
      events: [],
      intents: [],
    });
    expect(validateBundle(validBundle).valid).toBe(true);
  });

  test('init, callbacks and fork normalize payloads before events or intents are emitted', () => {
    const result = initRun(init, now);
    expect(result.outcome.accepted).toBe(true);
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
    const driver = Driver.restore(result);
    expect(driver.facts.bundle.sourceMap).toStrictEqual(clean);
    expect(driver.facts.baseline.parameters).toStrictEqual(clean);
    expect(driver.facts.baseline.entryArtifacts.seed!.meta).toStrictEqual(clean);
    expect(driver.onlyIntent('compile')).toMatchObject({ config: clean });
    const attempt = driver.attempt();
    const raw = { ...makeEnvelope(attempt), payload: dirty, workspaceSpec: dirty };
    const compiled = { ...raw, envelopeDigest: computeEnvelopeDigest(raw) };
    const compileResult = driver.signal({
      kind: 'AttemptReported',
      id: 'compile',
      state: 'compiled',
      attemptId: attempt.id,
      compiledContext: compiled,
    });
    expect(JSON.parse(JSON.stringify(compileResult))).toStrictEqual(compileResult);
    expect(driver.onlyIntent('start')).toMatchObject({
      envelope: { payload: clean, workspaceSpec: clean },
    });
    const output = artifact('out', attempt.id, { meta: dirty });
    driver.success({ out: output });
    expect(
      Object.values(driver.facts.activations).find(activation => activation.nodeId === 'A')!
        .producedArtifacts.out!.meta,
    ).toStrictEqual(clean);
    persisted(driver);
    const fork = initFork(
      {
        newRunId: 'fork-json',
        sourceEvents: driver.events,
        checkpointId: driver.checkpoint('A').checkpointId,
        draftBundle: validBundle,
      },
      now,
    );
    expect(fork.outcome.accepted).toBe(true);
    expect(JSON.parse(JSON.stringify(fork))).toStrictEqual(fork);
    const restored = Driver.restore(fork);
    expect(restored.facts.bundle.sourceMap).toStrictEqual(clean);
    persisted(restored);
    const bad = initFork(
      {
        newRunId: 'bad',
        sourceEvents: driver.events,
        checkpointId: driver.checkpoint('A').checkpointId,
        draftBundle: { ...validBundle, sourceMap: { bad: 1n } },
      },
      now,
    );
    expect(bad.outcome.accepted).toBe(false);
  });
  test('normalized Gate feedback and abort feedback participate in persistent events', () => {
    const template = sddTemplate(3);
    const driver = new Driver(template.bundle, template.entryArtifacts);
    driver.produce('design', 'design');
    const feedback = artifact('feedback', null, { meta: dirty });
    driver.decision('reject', feedback);
    expect(Object.values(driver.facts.recordedDecisions)[0]!.feedbackRef!.meta).toStrictEqual(
      clean,
    );
    const loop = Object.values(driver.facts.loopActivations).find(loop => loop.nodeId === 'sdd')!;
    driver.signal({
      kind: 'FlowRequested',
      id: 'abort',
      action: 'abort_iteration',
      actorId: 'tester',
      expectedIterationFrameId: loop.iterations[1]!.frameInstanceId,
      feedbackRef: feedback,
    });
    persisted(driver);
  });
});

describe('Verifier: runtime callback shape and evaluator overflow', () => {
  test('reject non-record successful outputs, including primitives with no keys', () => {
    const driver = new Driver(
      bundle(makeGraph('empty', { work: exec() }, [edge('work', 'ok', 'done', true)])),
    );
    const attempt = driver.compile();
    for (const outputs of [42, null, [], false, '', undefined, new Map()]) {
      rejectSignal(
        driver,
        {
          kind: 'AttemptReported',
          id: 'bad',
          state: 'succeeded',
          attemptId: attempt.id,
          outcome: 'ok',
          outputs,
        } as unknown as Signal,
        'invalid_outputs',
      );
    }
    driver.success();
    expect(driver.facts.status).toBe('completed');
  });
  test('reject JSON-invalid output fields without lock release or ID allocation', () => {
    const driver = new Driver(
      bundle(
        makeGraph('out', { work: exec({ out: textPort }, { writeScope: 'repo' }) }, [
          edge('work', 'ok', 'done', true),
        ]),
      ),
    );
    const attempt = driver.compile();
    rejectSignal(
      driver,
      {
        kind: 'AttemptReported',
        id: 'bad',
        state: 'succeeded',
        attemptId: attempt.id,
        outcome: 'ok',
        outputs: { out: artifact('out', attempt.id, { meta: { bad: 1n } }) },
      },
      'invalid_outputs',
    );
    expect(driver.facts.writeLocks).toStrictEqual({ repo: attempt.id });
  });
  test('reject malformed envelope fields even with matching envelope digest', () => {
    const driver = new Driver(
      bundle(makeGraph('empty', { work: exec() }, [edge('work', 'ok', 'done', true)])),
    );
    const attempt = driver.attempt();
    const envelope = makeEnvelope(attempt);
    const asset = { id: 'asset', version: 1, digest: 'digest' };
    const patches = [
      { instructions: 42 },
      { promptRef: null },
      { promptRef: { ...asset, kind: 'invalid' } },
      { promptRef: { ...asset, version: 0 } },
      { skills: {} },
      { skills: [{ ...asset, mode: 'invalid' }] },
      { skills: [asset] },
      { memories: [null] },
      { memories: [{ ...asset, digest: '' }] },
      { memories: {} },
      { lateBoundNotes: ['valid', 5] },
      { lateBoundNotes: null },
      { workspaceSpec: [] },
      { workspaceSpec: null },
      { toolPermissions: 42 },
      { payload: null },
      { payload: 42 },
      { inputs: null },
    ];
    for (const patch of patches) {
      const bad = { ...envelope, ...patch } as CompiledEnvelope;
      const compiledContext = { ...bad, envelopeDigest: computeEnvelopeDigest(bad) };
      rejectSignal(
        driver,
        {
          kind: 'AttemptReported',
          id: 'bad',
          state: 'compiled',
          attemptId: attempt.id,
          compiledContext,
        },
        'invalid_compiled_context',
      );
    }
    rejectSignal(
      driver,
      {
        kind: 'AttemptReported',
        id: 'bad-json',
        state: 'compiled',
        attemptId: attempt.id,
        compiledContext: { ...envelope, payload: { bad: 1n } },
      },
      'invalid_compiled_context',
    );
    const good = {
      ...envelope,
      instructions: 'instructions',
      promptRef: asset,
      skills: [{ ...asset, mode: 'optional' as const }],
      memories: [asset],
      lateBoundNotes: ['note'],
      workspaceSpec: {},
      toolPermissions: {},
    };
    driver.signal({
      kind: 'AttemptReported',
      id: 'valid',
      state: 'compiled',
      attemptId: attempt.id,
      compiledContext: { ...good, envelopeDigest: computeEnvelopeDigest(good) },
    });
    expect(driver.onlyIntent('start').kind).toBe('start');
  });
  test.each(['maximize', 'minimize'] as const)(
    'finite extremes with %s remain losslessly serializable',
    direction => {
      const candidate = artifact('candidate');
      const low = report('low', candidate, null, null, -Number.MAX_VALUE);
      const high = report('high', candidate, null, null, Number.MAX_VALUE);
      const spec: EvalGateSpec = {
        gateId: 'gate',
        evalSpecDigest: 'fixed-eval',
        objectiveMetric: 'score',
        direction,
        minImprovement: Number.MAX_VALUE,
      };
      const args = direction === 'maximize' ? ([low, high] as const) : ([high, low] as const);
      const improved = evaluateEvalGate(spec, ...args);
      expect(improved).toMatchObject({ decision: 'accept', reasonCode: 'improved' });
      expect(improved).not.toHaveProperty('delta');
      expect(JSON.parse(JSON.stringify(improved))).toStrictEqual(improved);
      const regressed = evaluateEvalGate(spec, args[1], args[0]);
      expect(regressed).toMatchObject({
        decision: 'reject',
        reasonCode: 'insufficient_improvement',
      });
      expect(regressed).not.toHaveProperty('delta');
      expect(JSON.parse(JSON.stringify(regressed))).toStrictEqual(regressed);
    },
  );
});

describe('Verifier: transitive Fork identifiers and frozen exited prefix', () => {
  test('gate instance IDs, decision payload digests and ancestor IDs remap at each generation', () => {
    const root = makeGraph(
      'gate',
      {
        review: { kind: 'gate', inputs: {}, outcomes: ['pass'] },
        B: exec(),
        C: exec(),
      },
      [edge('review', 'pass', 'B'), edge('B', 'ok', 'C'), edge('C', 'ok', 'done', true)],
    );
    const testBundle = bundle(root);
    const one = new Driver(testBundle, {}, 'one');
    const decision = one.decision('pass');
    const gateOf = (driver: Driver) =>
      Object.values(driver.facts.activations).find(activation => activation.nodeId === 'review')!
        .gate!;
    const original = gateOf(one);
    const two = Driver.restore(one.fork(testBundle, 'review', 'two'));
    const second = gateOf(two);
    expect(second.gateInstanceId).toMatch(/^two:gate:/);
    expect(second.gateInstanceId).not.toBe(original.gateInstanceId);
    expect(second.decision!.gateInstanceId).toBe(second.gateInstanceId);
    expect(second.status).toBe('decided');
    expect(two.facts.recordedDecisions).toStrictEqual({});
    rejectSignal(two, decision, 'stale_gate');
    if (decision.kind !== 'DecisionRecorded') {
      throw new Error('Expected gate decision');
    }
    rejectSignal(two, { ...decision, gateInstanceId: second.gateInstanceId }, 'stale_gate');
    two.success();
    expect(two.fork(testBundle, 'B', 'one').outcome).toMatchObject({
      accepted: false,
      code: 'invalid_fork_run_id',
    });
    const three = Driver.restore(two.fork(testBundle, 'B', 'three'));
    const third = gateOf(three);
    expect(third.gateInstanceId).toMatch(/^three:gate:/);
    expect(third.decision!.gateInstanceId).toBe(third.gateInstanceId);
    const { decisionId, decidedAt, payloadDigest, ...payload } = third.decision!;
    expect(payloadDigest).toBe(computeCanonicalDigest(payload));
    expect(decisionId).toBe(original.decision!.decisionId);
    expect(decidedAt).toBe(original.decision!.decidedAt);
    expect(third.status).toBe('decided');
    expect(three.facts.baseline.forkOrigin?.ancestorRunIds).toStrictEqual(['one', 'two']);
    persisted(three);
  });
  test('T-13: third generation rejects changed node from first-generation exited Call frame', () => {
    const child = makeGraph('child', { work: exec() }, [edge('work', 'ok', 'done', true)]);
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(child),
      inputMap: {},
      outputMaps: { done: {} },
    };
    const root = makeGraph('root', { A: call, B: exec(), C: exec() }, [
      edge('A', 'done', 'B'),
      edge('B', 'ok', 'C'),
      edge('C', 'ok', 'done', true),
    ]);
    const testBundle = bundle(root, child);
    const one = new Driver(testBundle, {}, 'one');
    one.success();
    expect(Object.values(one.facts.frames).find(frame => frame.callSiteId === 'A')?.status).toBe(
      'exited',
    );
    const two = Driver.restore(one.fork(testBundle, 'A', 'two'));
    expect(Object.values(two.facts.frames).some(frame => frame.callSiteId === 'A')).toBe(false);
    two.success();
    const changedChild = { ...child, nodes: { work: exec({}, { config: { changed: true } }) } };
    const changed = bundle(
      {
        ...root,
        nodes: { ...root.nodes, A: { ...call, graphDigest: computeGraphDigest(changedChild) } },
      },
      changedChild,
    );
    expect(validateBundle(changed).valid).toBe(true);
    expect(two.fork(changed, 'B', 'three')).toMatchObject({
      outcome: { accepted: false, code: 'fork_prefix_incompatible' },
      diagnostics: [{ graphPath: [{ nodeId: 'A', slot: 'call' }], nodeId: 'work' }],
    });
    const three = Driver.restore(two.fork(testBundle, 'B', 'three'));
    three.success();
    expect(three.facts.status).toBe('completed');
  });
});

describe('Verifier round 2: strict string graph references', () => {
  test('numeric entryNodeId cannot bypass required-input analysis', () => {
    const graph = makeGraph(
      'numeric-entry',
      { '1': exec({}, { inputs: { missing: { ...textPort, required: true } } }) },
      [edge('1', 'ok', 'done', true)],
    );
    const invalid = bundle({ ...graph, entryNodeId: 1 } as unknown as GraphDef);
    expect(validateBundle(invalid)).toMatchObject({
      valid: false,
      diagnostics: [{ code: 'missing_entry_node', graphDigest: invalid.entry }],
    });
    expect(validateBundle(bundle(graph)).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'missing_input_on_path', nodeId: '1', port: 'missing' }),
      ]),
    );
    const valid = bundle({ ...graph, inputs: { missing: textPort } });
    expect(validateBundle(valid).valid).toBe(true);
    const driver = new Driver(valid, { missing: artifact('missing') });
    driver.success();
    expect(driver.facts.status).toBe('completed');
  });

  test('edge IDs, sources, outcomes and targets cannot be coerced from numeric values', () => {
    const graph = makeGraph(
      'numeric-edge',
      { '1': exec({}, { outcomes: ['1'] }), '2': exec() },
      [edge('1', '1', '2'), edge('2', 'ok', '3', true)],
      { '3': { outputs: {} } },
    );
    expect(validateBundle(bundle(graph)).valid).toBe(true);
    const variants = [
      { ...graph.edges[0]!, id: 1 },
      { ...graph.edges[0]!, from: 1 },
      { ...graph.edges[0]!, outcome: 1 },
      { ...graph.edges[0]!, to: { kind: 'node', nodeId: 2 } },
    ];
    for (const invalidEdge of variants) {
      const invalid = bundle({
        ...graph,
        edges: [invalidEdge, graph.edges[1]!],
      } as unknown as GraphDef);
      expect(validateBundle(invalid).valid).toBe(false);
    }
    const invalid = bundle({
      ...graph,
      edges: [graph.edges[0]!, { ...graph.edges[1]!, to: { kind: 'graph_outcome', outcome: 3 } }],
    } as unknown as GraphDef);
    expect(validateBundle(invalid).diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'invalid_edge_target' })]),
    );
    const valid = bundle(graph);
    const numericEntry = { ...valid, entry: 1 } as unknown as WorkflowBundle;
    expect(
      validateBundle({ ...numericEntry, bundleDigest: computeBundleDigest(numericEntry) })
        .diagnostics,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'missing_entry' })]));
  });

  test('Call/Loop references and mapping port values must be strings', () => {
    const child = makeGraph(
      'child',
      { work: exec({ '1': textPort }) },
      [edge('work', 'ok', 'done', true)],
      { done: { outputs: { '1': textPort } } },
      { '1': { ...textPort, required: false } },
    );
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(child),
      inputMap: { '1': '1' },
      outputMaps: { done: { '1': '1' } },
    };
    const root = makeGraph(
      'root',
      { call },
      [edge('call', 'done', 'done', true)],
      { done: { outputs: {} } },
      { '1': textPort },
    );
    function callWith(patch: Record<string, unknown>) {
      return bundle({ ...root, nodes: { call: { ...call, ...patch } as CallNode } }, child);
    }
    expect(validateBundle(callWith({})).valid).toBe(true);
    for (const patch of [
      { graphDigest: 1 },
      { inputMap: { '1': 1 } },
      { outputMaps: { done: { '1': 1 } } },
    ]) {
      expect(validateBundle(callWith(patch)).valid).toBe(false);
    }
    const template = searchTemplate({ baseline: true });
    const loop = template.root.nodes.search as LoopNode;
    function loopWith(patch: Record<string, unknown>) {
      return bundle(
        { ...template.root, nodes: { search: { ...loop, ...patch } as LoopNode } },
        template.body,
      );
    }
    for (const patch of [
      { bodyGraphDigest: 1 },
      { inputMap: { incumbent: 1 } },
      { carry: { incumbent: { initialFromParentPort: 1 } } },
      { carry: { incumbent: { fromBodyOutputPort: { again: 1 } } } },
    ]) {
      expect(validateBundle(loopWith(patch)).valid).toBe(false);
    }
    for (const field of [
      'candidateBodyPort',
      'reportBodyPort',
      'baselineCandidateParentPort',
      'baselineReportParentPort',
      'bestCandidateParentPort',
      'bestReportParentPort',
      'injectIncumbentCandidatePort',
      'injectIncumbentReportPort',
    ]) {
      expect(validateBundle(loopWith({ selection: { ...loop.selection, [field]: 1 } })).valid).toBe(
        false,
      );
    }
    const consumer = makeGraph(
      'consumer',
      {
        work: exec(
          {},
          { inputs: { '1': { ...textPort, required: true, fromPort: 1 } as unknown as InputSpec } },
        ),
      },
      [edge('work', 'ok', 'done', true)],
      { done: { outputs: {} } },
      { '1': textPort },
    );
    expect(validateBundle(bundle(consumer)).valid).toBe(false);
  });
});

describe('Verifier round 2: T-02 hard gate and threshold', () => {
  test.each([true, false])('baseline at threshold, current hard gate %s', hardGatePassed => {
    const template = searchTemplate({ baseline: true, budget: 1, threshold: 2, stop: true });
    const driver = new Driver(template.bundle, template.entryArtifacts);
    const { generator, candidate } = completedGenerator(driver);
    const evaluator = driver.compile(driver.attempt('E'));
    const ref = report('R1', candidate, generator, evaluator, 1, hardGatePassed);
    driver.success({ report: ref }, 'stop', evaluator);
    const loop = Object.values(driver.facts.loopActivations)[0]!;
    expect(loop.stopReason).toBe(hardGatePassed ? 'target_met' : 'early_stop');
    expect(driver.facts.completedOutcome).toBe(
      hardGatePassed ? 'target_met' : 'completed_with_incumbent',
    );
    expect(loop.incumbentIndex).toBe(0);
    expect(driver.outputs()).toStrictEqual({
      best: template.baseline,
      bestReport: template.baselineReport,
    });
  });

  test('failed hard gate without a stop outcome uses budget exhaustion even with threshold-reaching baseline', () => {
    const template = searchTemplate({ baseline: true, budget: 1, threshold: 2 });
    const driver = new Driver(template.bundle, template.entryArtifacts);
    const { generator, candidate } = completedGenerator(driver);
    const evaluator = driver.compile(driver.attempt('E'));
    driver.success(
      { report: report('R1', candidate, generator, evaluator, 3, false) },
      'ok',
      evaluator,
    );
    expect(Object.values(driver.facts.loopActivations)[0]!.stopReason).toBe('budget_exhausted');
    expect(driver.facts.completedOutcome).toBe('completed_with_incumbent');
    expect(driver.outputs()).toStrictEqual({
      best: template.baseline,
      bestReport: template.baselineReport,
    });
  });

  test('failed hard gate with no baseline and stop outcome has no valid candidate', () => {
    const template = searchTemplate({ budget: 1, threshold: 2, stop: true });
    const driver = new Driver(template.bundle);
    const { generator, candidate } = completedGenerator(driver);
    const evaluator = driver.compile(driver.attempt('E'));
    driver.success(
      { report: report('R1', candidate, generator, evaluator, 3, false) },
      'stop',
      evaluator,
    );
    expect(Object.values(driver.facts.loopActivations)[0]!.stopReason).toBe('early_stop');
    expect(driver.facts.completedOutcome).toBe('no_valid_candidate');
    expect(driver.outputs()).toStrictEqual({});
  });
});

describe('Verifier round 2: required signal and repository shape', () => {
  const badNames = [undefined, '', null, 42, [], {}];

  test('all signals require nonempty id before committing any events', () => {
    const driver = new Driver(
      bundle(makeGraph('work', { work: exec() }, [edge('work', 'ok', 'done', true)])),
    );
    const attempt = driver.attempt();
    for (const id of badNames) {
      rejectSignal(
        driver,
        {
          kind: 'AttemptReported',
          id,
          attemptId: attempt.id,
          state: 'compiled',
          compiledContext: makeEnvelope(attempt),
        } as unknown as Signal,
        'invalid_signal',
      );
      rejectSignal(
        driver,
        { kind: 'FlowRequested', id, actorId: 'actor', action: 'cancel' } as unknown as Signal,
        'invalid_signal',
      );
    }
    for (const actorId of badNames) {
      rejectSignal(
        driver,
        { kind: 'FlowRequested', id: 'request', actorId, action: 'cancel' } as unknown as Signal,
        'invalid_signal',
      );
    }
    driver.compile();
    expect(driver.onlyIntent('start').kind).toBe('start');
  });

  test('DecisionRecorded requires every nonempty identifier', () => {
    const driver = new Driver(
      bundle(
        makeGraph('gate', { review: { kind: 'gate', inputs: {}, outcomes: ['pass'] } }, [
          edge('review', 'pass', 'done', true),
        ]),
      ),
    );
    const gate = Object.values(driver.facts.activations)[0]!.gate!;
    const valid: Signal = {
      kind: 'DecisionRecorded',
      id: 'decision',
      decisionId: 'D1',
      gateInstanceId: gate.gateInstanceId,
      bindingDigest: gate.bindingDigest,
      actorId: 'actor',
      outcome: 'pass',
    };
    for (const field of ['id', 'decisionId', 'gateInstanceId', 'bindingDigest', 'actorId']) {
      for (const value of badNames) {
        rejectSignal(
          driver,
          { ...valid, [field]: value } as unknown as Signal,
          field === 'id' ? 'invalid_signal' : 'invalid_decision',
        );
      }
    }
    driver.signal(valid);
    expect(driver.facts.status).toBe('completed');
    expect(driver.facts.recordedDecisions.D1).toBeDefined();
    expect(driver.signal(valid).events).toStrictEqual([]);
  });

  test('initRun rejects malformed repository maps and records a valid snapshot', () => {
    const testBundle = bundle(
      makeGraph('work', { work: exec() }, [edge('work', 'ok', 'done', true)]),
    );
    const input: InitRunInput = {
      runId: 'repo-run',
      bundle: testBundle,
      runMode: 'debug',
      parameters: {},
      entryArtifacts: {},
    };
    const valid = { repoId: 'repo-1', baseCommit: 'commit-1' };
    const invalid = [
      null,
      42,
      [],
      { repo: 42 },
      { repo: null },
      { repo: [] },
      { repo: {} },
      { repo: { ...valid, repoId: '' } },
      { repo: { ...valid, repoId: 1 } },
      { repo: { ...valid, baseCommit: '' } },
      { repo: { ...valid, baseCommit: null } },
      { repo: { ...valid, targetBranch: 1 } },
      { repo: { ...valid, targetBranch: null } },
    ];
    for (const repositories of invalid) {
      expect(initRun({ ...input, repositories } as unknown as InitRunInput, now)).toStrictEqual({
        outcome: { accepted: false, code: 'invalid_baseline', message: 'invalid_baseline' },
        events: [],
        intents: [],
        waitingReasons: [],
      });
    }
    const repositories = {
      repo: valid,
      other: { ...valid, repoId: 'repo-2', targetBranch: 'main' },
    };
    const driver = Driver.restore(initRun({ ...input, repositories }, now));
    expect(driver.facts.baseline.repositories).toStrictEqual(repositories);
    persisted(driver);
    expect(initRun(input, now).outcome.accepted).toBe(true);
    expect(initRun({ ...input, repositories: {} }, now).outcome.accepted).toBe(true);
  });
});

describe('Verifier round 2: precise malformed mapping diagnostics', () => {
  test('Call mapping errors point solely to the offending field', () => {
    const child = makeGraph('child', { work: exec() }, [edge('work', 'ok', 'done', true)]);
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(child),
      inputMap: {},
      outputMaps: { done: {} },
    };
    const graph = makeGraph('root', { call }, [edge('call', 'done', 'done', true)]);
    for (const [field, code] of [
      ['inputMap', 'invalid_call_input_map'],
      ['outputMaps', 'invalid_call_output_maps'],
    ] as const) {
      for (const value of [null, 42, []]) {
        const testBundle = bundle(
          { ...graph, nodes: { call: { ...call, [field]: value } as CallNode } },
          child,
        );
        expect(validateBundle(testBundle)).toStrictEqual({
          valid: false,
          diagnostics: [
            {
              code,
              graphDigest: testBundle.entry,
              nodeId: 'call',
              message: `Call.${field} must be a plain object`,
            },
          ],
        });
      }
    }
    const valid = bundle(graph, child);
    const invalidClass = {
      ...valid,
      graphs: {
        ...valid.graphs,
        [valid.entry]: {
          ...graph,
          nodes: { call: { ...call, inputMap: new Map() } as unknown as CallNode },
        },
      },
    };
    expect(validateBundle(invalidClass)).toStrictEqual({
      valid: false,
      diagnostics: [
        {
          code: 'invalid_call_input_map',
          graphDigest: valid.entry,
          nodeId: 'call',
          message: 'Call.inputMap must be a plain object',
        },
      ],
    });
    const testBundle = bundle(
      { ...graph, nodes: { call: { ...call, outputMaps: { done: null } } as unknown as CallNode } },
      child,
    );
    expect(validateBundle(testBundle)).toStrictEqual({
      valid: false,
      diagnostics: [
        {
          code: 'invalid_call_output_maps',
          graphDigest: testBundle.entry,
          nodeId: 'call',
          message: 'Call.outputMaps[done] must be a plain object',
        },
      ],
    });
  });

  test('Loop mapping errors point solely to the offending field', () => {
    const template = sddTemplate();
    const node = template.root.nodes.sdd as LoopNode;
    for (const [field, code] of [
      ['inputMap', 'invalid_loop_input_map'],
      ['carry', 'invalid_loop_carry'],
    ] as const) {
      for (const value of [null, 42, []]) {
        const testBundle = bundle(
          { ...template.root, nodes: { sdd: { ...node, [field]: value } as LoopNode } },
          template.outer,
          template.inner,
        );
        expect(validateBundle(testBundle)).toStrictEqual({
          valid: false,
          diagnostics: [
            {
              code,
              graphDigest: testBundle.entry,
              nodeId: 'sdd',
              message: `Loop.${field} must be a plain object`,
            },
          ],
        });
      }
    }
    const badCarry = bundle(
      {
        ...template.root,
        nodes: { sdd: { ...node, carry: { feedback: null } } as unknown as LoopNode },
      },
      template.outer,
      template.inner,
    );
    expect(validateBundle(badCarry)).toStrictEqual({
      valid: false,
      diagnostics: [
        {
          code: 'invalid_loop_carry',
          graphDigest: badCarry.entry,
          nodeId: 'sdd',
          port: 'feedback',
          message: 'Loop.carry[feedback] must be a plain object',
        },
      ],
    });
    const badMaps = bundle(
      {
        ...template.root,
        nodes: {
          sdd: {
            ...node,
            selection: { ...node.selection, outputMaps: null },
          } as unknown as LoopNode,
        },
      },
      template.outer,
      template.inner,
    );
    expect(validateBundle(badMaps)).toStrictEqual({
      valid: false,
      diagnostics: [
        {
          code: 'invalid_loop_output_maps',
          graphDigest: badMaps.entry,
          nodeId: 'sdd',
          message: 'Loop.selection.outputMaps must be a plain object',
        },
      ],
    });
    const testBundle = bundle(
      {
        ...template.root,
        nodes: {
          sdd: {
            ...node,
            selection: {
              ...node.selection,
              outputMaps: { done: { impl: 'impl' }, budget_exhausted: null },
            },
          } as unknown as LoopNode,
        },
      },
      template.outer,
      template.inner,
    );
    expect(validateBundle(testBundle)).toStrictEqual({
      valid: false,
      diagnostics: [
        {
          code: 'invalid_loop_output_maps',
          graphDigest: testBundle.entry,
          nodeId: 'sdd',
          message: 'Loop.selection.outputMaps[budget_exhausted] must be a plain object',
        },
      ],
    });
  });

  test('FlowRequested IDs must be non-empty strings (rejects array coercion) and throwing getters return invalid_signal', () => {
    const graph: GraphDef = {
      id: 'explicit-only',
      version: 1,
      inputs: { seed: { kind: 'text' } },
      outcomes: { done: { outputs: { out: { kind: 'text' } } } },
      entryNodeId: 'step',
      nodes: {
        step: {
          kind: 'exec',
          runner: { id: 'r', version: 1 },
          config: {},
          activationMode: 'explicit',
          inputs: { seed: { kind: 'text', required: true } },
          outputs: { out: { kind: 'text' } },
          outcomes: ['ok'],
        },
      },
      edges: [
        { id: 'e1', from: 'step', outcome: 'ok', to: { kind: 'graph_outcome', outcome: 'done' } },
      ],
    };
    const testBundle = bundle(graph);
    const init = initRun(
      {
        runId: 'id-guard',
        bundle: testBundle,
        runMode: 'debug',
        parameters: {},
        entryArtifacts: { seed: artifact('seed') },
      },
      { now: '2026-01-01T00:00:00Z' },
    );
    expect(init.outcome).toStrictEqual({ accepted: true });
    const facts = applyEvents(null, init.events);
    const actId = facts.frames[facts.rootFrameId]!.currentActivationId!;
    const badSubmit = advance(
      facts,
      {
        id: 's1',
        kind: 'FlowRequested',
        actorId: 'u',
        action: 'submit',
        targetActivationId: [actId],
      } as unknown as Signal,
      { now: '2026-01-01T00:00:01Z' },
    );
    expect(badSubmit.outcome).toMatchObject({ accepted: false, code: 'invalid_signal' });
    expect(badSubmit.events).toStrictEqual([]);
    expect(badSubmit.intents).toStrictEqual([]);
    const badRetry = advance(
      facts,
      {
        id: 's2',
        kind: 'FlowRequested',
        actorId: 'u',
        action: 'retry_step',
        targetActivationId: [actId],
        failedAttemptId: ['x'],
      } as unknown as Signal,
      { now: '2026-01-01T00:00:01Z' },
    );
    expect(badRetry.outcome).toMatchObject({ accepted: false, code: 'invalid_signal' });
    const badAbort = advance(
      facts,
      {
        id: 's3',
        kind: 'FlowRequested',
        actorId: 'u',
        action: 'abort_iteration',
        expectedIterationFrameId: [facts.rootFrameId],
      } as unknown as Signal,
      { now: '2026-01-01T00:00:01Z' },
    );
    expect(badAbort.outcome).toMatchObject({ accepted: false, code: 'invalid_signal' });
    const getterSignal = Object.defineProperty({ id: 's4' }, 'kind', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const badGetter = advance(facts, getterSignal as unknown as Signal, {
      now: '2026-01-01T00:00:01Z',
    });
    expect(badGetter.outcome).toMatchObject({ accepted: false, code: 'invalid_signal' });
    expect(badGetter.events).toStrictEqual([]);
    expect(badGetter.intents).toStrictEqual([]);

    const badRunInput = Object.defineProperty(
      { runId: 'getter-run', runMode: 'debug', parameters: {}, entryArtifacts: {} },
      'bundle',
      {
        enumerable: true,
        get() {
          throw new Error('getter-probe');
        },
      },
    );
    const badRun = initRun(badRunInput as unknown as InitRunInput, now);
    expect(badRun.outcome).toMatchObject({ accepted: false, code: 'invalid_baseline' });
    expect(badRun.events).toStrictEqual([]);
    expect(badRun.intents).toStrictEqual([]);

    const badForkInput = Object.defineProperty(
      { newRunId: 'getter-fork', sourceEvents: [], checkpointId: 'cp' },
      'draftBundle',
      {
        enumerable: true,
        get() {
          throw new Error('getter-probe');
        },
      },
    );
    const badFork = initFork(badForkInput as unknown as Parameters<typeof initFork>[0], now);
    expect(badFork.outcome).toMatchObject({ accepted: false, code: 'invalid_source_events' });
    expect(badFork.events).toStrictEqual([]);
    expect(badFork.intents).toStrictEqual([]);
  });
});

describe('Stage 2 prerequisite: Fork mode and read-only projections', () => {
  const workflow = bundle(
    makeGraph(
      'fork-mode',
      { A: exec(), B: exec(), C: exec() },
      [edge('A', 'ok', 'B'), edge('B', 'ok', 'C'), edge('C', 'ok', 'done', true)],
      { done: { outputs: {} } },
    ),
  );

  function sourceRun(runMode: InitRunInput['runMode']) {
    const driver = Driver.restore(
      initRun(
        { runId: 'source', bundle: workflow, runMode, parameters: {}, entryArtifacts: {} },
        now,
      ),
    );
    driver.success();
    return driver;
  }

  function forkInput(driver: Driver, nodeId = 'A', newRunId = 'child'): InitForkInput {
    return {
      newRunId,
      sourceEvents: driver.events,
      checkpointId: driver.checkpoint(nodeId).checkpointId,
      draftBundle: workflow,
    };
  }

  function rejectMode(input: InitForkInput, code: string) {
    const result = initFork(input, now);
    expect(result.outcome).toStrictEqual({
      accepted: false,
      code,
      message: expect.any(String),
    });
    expect(result).toMatchObject({
      diagnostics: [{ code, message: expect.any(String) }],
    });
    if (!result.outcome.accepted && 'diagnostics' in result) {
      expect(result.diagnostics).toStrictEqual([{ code, message: result.outcome.message }]);
    }
    expect(result.events).toStrictEqual([]);
    expect(result.intents).toStrictEqual([]);
    expect(result.waitingReasons).toStrictEqual([]);
  }

  test.each(['omitted', 'debug', 'production'] as const)(
    'production source with %s target mode persists the requested mode without changing the source',
    mode => {
      const source = sourceRun('production');
      const before = structuredClone(source.events);
      const input = forkInput(source);
      const target = mode === 'omitted' ? 'debug' : mode;
      const fork = initFork(mode === 'omitted' ? input : { ...input, runMode: mode }, now);
      expect(fork.outcome.accepted).toBe(true);
      expect(fork.events[0]).toMatchObject({
        kind: 'RunInitialized',
        baseline: { runMode: target },
      });
      const child = Driver.restore(fork);
      expect(child.facts.baseline.runMode).toBe(target);
      persisted(child);
      expect(source.events).toStrictEqual(before);
      expect(source.facts.baseline.runMode).toBe('production');
      expect(applyEvents(null, source.events).baseline.runMode).toBe('production');
      persisted(source);
    },
  );

  test('debug source cannot fork into production', () => {
    const source = sourceRun('debug');
    rejectMode({ ...forkInput(source), runMode: 'production' }, 'fork_mode_escalation');
  });

  test('production to debug to production is rejected across generations', () => {
    const source = sourceRun('production');
    const child = Driver.restore(initFork(forkInput(source), now));
    expect(child.facts.baseline.runMode).toBe('debug');
    child.success();
    rejectMode(
      { ...forkInput(child, 'B', 'grandchild'), runMode: 'production' },
      'fork_mode_escalation',
    );
  });

  test.each(
    [null, 'staging', 42, ['debug'], {}, true, NaN, 1n, Symbol('debug')].map(value => ({ value })),
  )('rejects invalid fork mode $value before JSON normalization', ({ value }) => {
    const source = sourceRun('production');
    rejectMode(
      { ...forkInput(source), runMode: value } as unknown as InitForkInput,
      'invalid_fork_run_mode',
    );
  });

  test('throwing runMode getter is rejected without emitting events or intents', () => {
    const source = sourceRun('production');
    const input = Object.defineProperty(forkInput(source), 'runMode', {
      enumerable: true,
      get() {
        throw new Error('getter-probe');
      },
    });
    rejectMode(input, 'invalid_fork_run_mode');
  });

  test.each(['plugin', 'payload', 'inputs'] as const)(
    'public envelope guard rejects throwing %s getters',
    field => {
      const envelope = makeEnvelope(sourceRun('debug').attempt());
      const malformed = Object.defineProperty(envelope, field, {
        enumerable: true,
        get() {
          throw new Error('getter-probe');
        },
      });
      expect(validCompiledEnvelope(malformed)).toBe(false);
    },
  );

  test.each(['inputs', 'skills', 'memories', 'lateBoundNotes'] as const)(
    'public envelope guard rejects sparse %s arrays',
    field => {
      const envelope = makeEnvelope(sourceRun('debug').attempt());
      expect(validCompiledEnvelope({ ...envelope, [field]: new Array(1) })).toBe(false);
    },
  );

  test.each(['payload', 'workspaceSpec', 'toolPermissions'] as const)(
    'public envelope guard rejects noncanonical JSON in %s',
    field => {
      const envelope = makeEnvelope(sourceRun('debug').attempt());
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const getterPayload = Object.defineProperty({}, 'bad', {
        enumerable: true,
        get() {
          throw new Error('getter-probe');
        },
      });
      for (const malformed of [
        { bad: NaN },
        { bad: Infinity },
        { bad: Symbol('invalid') },
        { [Symbol('invalid')]: true },
        cyclic,
        getterPayload,
      ]) {
        expect(validCompiledEnvelope({ ...envelope, [field]: malformed })).toBe(false);
      }
    },
  );

  test('public envelope guard rejects non-enumerable required fields dropped by normalization', () => {
    const envelope = makeEnvelope(sourceRun('debug').attempt());
    const hiddenInputs = { ...envelope };
    Object.defineProperty(hiddenInputs, 'inputs', {
      value: envelope.inputs,
      enumerable: false,
      configurable: true,
    });
    expect(validCompiledEnvelope(hiddenInputs)).toBe(false);
  });

  test('root exports project waiting reasons from replayed facts and validate envelope shape', () => {
    const initial = initRun(
      {
        runId: 'projection',
        bundle: workflow,
        runMode: 'debug',
        parameters: {},
        entryArtifacts: {},
      },
      now,
    );
    const driver = Driver.restore(initial);
    expect(initial.waitingReasons).not.toStrictEqual([]);
    expect(projectWaitingReasons(applyEvents(null, driver.events))).toStrictEqual(
      initial.waitingReasons,
    );
    const attempt = driver.attempt();
    const envelope = makeEnvelope(attempt);
    expect(validCompiledEnvelope(envelope)).toBe(true);
    expect(validCompiledEnvelope({ ...envelope, payload: null })).toBe(false);
    driver.compile(attempt);
    expect(driver.last.waitingReasons).not.toStrictEqual(initial.waitingReasons);
    expect(projectWaitingReasons(applyEvents(null, driver.events))).toStrictEqual(
      driver.last.waitingReasons,
    );
    persisted(driver);
  });
});
