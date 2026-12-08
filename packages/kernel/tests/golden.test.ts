import { describe, expect, test } from 'vitest';
import { badBundles, diamond } from '../../../fixtures/invalid-bundles/static.js';
import {
  callTemplate,
  sddTemplate,
  searchTemplate,
} from '../../../fixtures/scenarios/benchmarks.js';
import { Driver } from '../../../fixtures/scenarios/driver.js';
import {
  artifact,
  bundle,
  edge,
  envelope,
  exec,
  graph as makeGraph,
  now,
  report,
  textPort,
} from '../../../fixtures/templates/kernel.js';
import type {
  ArtifactRef,
  Attempt,
  EvalGateSpec,
  EvolutionProposal,
  LoopNode,
  RunFactsProjection,
  Signal,
} from '../src/index.js';
import {
  advance,
  applyEvents,
  computeGraphDigest,
  evaluateEvalGate,
  initFork,
  projectTrajectory,
  validateBundle,
} from '../src/index.js';

function runSearch(
  driver: Driver,
  iteration: number,
  score: number,
  hard = true,
  options: {
    mismatch?: 'candidate' | 'spec' | 'attribution' | 'evaluator';
    stop?: boolean;
    router?: boolean;
  } = {},
) {
  const generatorAttempt = driver.compile(driver.attempt('G'));
  const candidate = artifact(`C${iteration}`, generatorAttempt.id, {
    parents: [{ id: 'source', version: iteration, digest: `source-${iteration}` }],
  });
  driver.success({ candidate }, 'ok', generatorAttempt);
  const evaluatorAttempt = driver.compile(driver.attempt('E'));
  const reportRef = report(
    `R${iteration}`,
    candidate,
    generatorAttempt,
    evaluatorAttempt,
    score,
    hard,
    options.mismatch === 'candidate'
      ? { candidatePointer: { ...candidate, id: 'wrong' } }
      : options.mismatch === 'spec'
        ? { evalSpecDigest: 'wrong' }
        : options.mismatch === 'attribution'
          ? { generatorEnvelopeDigest: 'wrong' }
          : options.mismatch === 'evaluator'
            ? {
                evaluator: {
                  id: evaluatorAttempt.runner.id,
                  version: evaluatorAttempt.runner.version,
                  envelopeDigest: 'wrong',
                },
              }
            : hard
              ? {}
              : { failureCategory: 'candidate_compile_error' },
  );
  driver.success(
    { report: reportRef },
    options.stop && !options.router ? 'stop' : 'ok',
    evaluatorAttempt,
  );
  if (options.router) {
    driver.success({}, options.stop ? 'stop' : 'ok', driver.attempt('C'));
  }
  return { candidate, report: reportRef };
}
const loop = (driver: Driver, nodeId = 'search') =>
  Object.values(driver.facts.loopActivations).find(loop => loop.nodeId === nodeId)!;
const current = (driver: Driver, nodeId: string) =>
  Object.values(driver.facts.activations).findLast(
    activation =>
      activation.nodeId === nodeId &&
      (activation.status === 'active' || activation.status === 'awaiting_submit'),
  )!;
const abort = (driver: Driver, id: string, feedbackRef?: ArtifactRef) =>
  driver.signal({
    kind: 'FlowRequested',
    id: 'abort',
    action: 'abort_iteration',
    actorId: 'tester',
    expectedIterationFrameId: id,
    ...(feedbackRef ? { feedbackRef } : {}),
  });
const cancel = (driver: Driver) =>
  driver.signal({ kind: 'FlowRequested', id: 'cancel', action: 'cancel', actorId: 'tester' });
const stop = (driver: Driver, attempt: Attempt) =>
  driver.signal({
    kind: 'AttemptReported',
    id: 'stopped',
    attemptId: attempt.id,
    state: 'stopped',
  });
const expectRejected = (driver: Driver, signal: Signal, code: string) => {
  const facts = driver.facts;
  expect(driver.signal(signal)).toMatchObject({
    outcome: { accepted: false, code },
    events: [],
    intents: [],
  });
  expect(driver.facts).toBe(facts);
};
const trial = (options: Parameters<typeof searchTemplate>[0] = {}) => {
  const template = searchTemplate(options);
  expect(validateBundle(template.bundle)).toEqual({ valid: true, diagnostics: [] });
  return new Driver(template.bundle, template.entryArtifacts);
};
const evalSpec: EvalGateSpec = {
  gateId: 'rsi',
  evalSpecDigest: 'fixed-eval',
  objectiveMetric: 'score',
  direction: 'maximize',
  minImprovement: 0.1,
};

describe('Four golden benchmarks', () => {
  test('M-A: C3 original candidate and report after four iterations', () => {
    const driver = trial();
    const firstResult = runSearch(driver, 1, 1.1);
    const secondResult = runSearch(driver, 2, 0.95);
    const thirdResult = runSearch(driver, 3, 1.35);
    const rejectedResult = runSearch(driver, 4, 0, false);
    expect(driver.facts.status).toBe('completed');
    expect(driver.facts.completedOutcome).toBe('completed_with_incumbent');
    expect(driver.outputs()).toEqual({
      best: thirdResult.candidate,
      bestReport: thirdResult.report,
    });
    const trajectory = projectTrajectory(driver.facts);
    expect(trajectory.totalAttempts).toBe(8);
    expect(trajectory.loops[0]).toMatchObject({
      startedIterations: 4,
      incumbent: { candidateRef: thirdResult.candidate, iteration: 3 },
      stopReason: 'budget_exhausted',
    });
    expect(
      trajectory.loops[0]!.candidates.map(candidateRecord => candidateRecord.candidateRef),
    ).toEqual([
      firstResult.candidate,
      secondResult.candidate,
      thirdResult.candidate,
      rejectedResult.candidate,
    ]);
    expect(
      driver.events
        .filter(event => event.kind === 'LoopCandidateRecorded')
        .map(event => event.nextIncumbentIndex),
    ).toEqual([0, 0, 2, 2]);
  });
  test('M-B: baseline preparation, RSI verdicts and nested fork with new graph digests', () => {
    const opts = { baseline: true, prepare: true, router: true, budget: 2 };
    const template = searchTemplate(opts);
    const driver = new Driver(template.bundle);
    const prep = driver.compile();
    const base = artifact('B0', prep.id);
    const baselineReport = report('R0', base, prep, prep, 1);
    driver.success({ baseline: base, baselineReport }, 'ok', prep);
    const alternative = searchTemplate({ ...opts, changeGenerator: true });
    const proposal: EvolutionProposal = {
      proposalId: 'p1',
      baselineBundleDigest: template.bundle.bundleDigest,
      proposedBundleDigest: alternative.bundle.bundleDigest,
      targetChangeSummary: 'Prompt and memories',
      evidenceRunIds: ['run'],
      evalSpecDigest: 'fixed-eval',
    };
    const fork = initFork(
      {
        newRunId: 'proposal',
        sourceEvents: driver.events,
        checkpointId: driver.checkpoint('prepare').checkpointId,
        draftBundle: alternative.bundle,
        proposalId: proposal.proposalId,
      },
      now,
    );
    expect(fork.outcome.accepted).toBe(true);
    const improvedRun = Driver.restore(fork);
    expect(improvedRun.facts.baseline.forkOrigin?.proposalId).toBe('p1');
    expect(improvedRun.onlyIntent('compile')).toMatchObject({
      config: { promptRef: { id: 'edited', version: 2 }, memories: [{ id: 'new', version: 1 }] },
    });
    runSearch(improvedRun, 1, 1.3, true, { router: true });
    runSearch(improvedRun, 2, 1.2, true, { router: true });
    improvedRun.success();
    expect(
      evaluateEvalGate(evalSpec, baselineReport, improvedRun.outputs().bestReport!).decision,
    ).toBe('accept');
    const regressed = Driver.restore(
      initFork(
        {
          newRunId: 'regressed',
          sourceEvents: driver.events,
          checkpointId: driver.checkpoint('prepare').checkpointId,
          draftBundle: alternative.bundle,
          proposalId: 'p2',
        },
        now,
      ),
    );
    const regressedWinner = runSearch(regressed, 1, 1.05, true, { router: true });
    runSearch(regressed, 2, 1.02, true, { router: true });
    regressed.success();
    expect(regressed.outputs().bestReport).toStrictEqual(regressedWinner.report);
    expect(regressed.outputs().bestReport).not.toStrictEqual(baselineReport);
    expect(
      evaluateEvalGate(evalSpec, baselineReport, regressed.outputs().bestReport!),
    ).toMatchObject({
      decision: 'reject',
      reasonCode: 'insufficient_improvement',
      baselineScore: 1,
      proposedScore: 1.05,
    });
    const generatorAttempt = driver.compile();
    const candidate = artifact('C1', generatorAttempt.id);
    driver.success({ candidate }, 'ok', generatorAttempt);
    const draft = searchTemplate({ ...opts, changeRouter: true });
    expect(draft.bundle.entry).not.toBe(template.bundle.entry);
    expect(computeGraphDigest(draft.body)).not.toBe(computeGraphDigest(template.body));
    const result = driver.fork(draft.bundle, 'G');
    expect(result.outcome.accepted).toBe(true);
    const child = Driver.restore(result);
    expect(loop(child).candidates[0]).toMatchObject({
      iteration: 0,
      candidateRef: base,
      recordedSourceRunId: 'run',
    });
    expect(loop(child).startedIterations).toBe(1);
    const evaluatorAttempt = child.compile();
    child.success(
      { report: report('fork-R1', candidate, generatorAttempt, evaluatorAttempt, 1.1) },
      'ok',
      evaluatorAttempt,
    );
    expect(child.attempt('C').runner.id).toBe('builtin:router');
    expect(child.onlyIntent('compile')).toMatchObject({ config: { changed: true } });
    expect(driver.attempt('E').status).toBe('pending_compile');
    const original = driver.compile();
    driver.success(
      { report: report('original-R1', candidate, generatorAttempt, original, 1.2) },
      'ok',
      original,
    );
    expect(driver.onlyIntent('compile')).toMatchObject({ config: { changed: false } });
    driver.success({}, 'ok', driver.attempt('C'));
    runSearch(driver, 2, 1.4, true, { router: true });
    driver.success();
    expect(driver.facts.status).toBe('completed');
  });
  test('M-C: outer feedback, inner carry and design not re-run', () => {
    const template = sddTemplate();
    expect(validateBundle(template.bundle).valid).toBe(true);
    const driver = new Driver(template.bundle, template.entryArtifacts);
    driver.produce('design', 'design-1');
    const feedback = artifact('human-feedback');
    driver.decision('reject', feedback);
    expect(driver.attempt('design').bindings).toEqual([
      { consumerPort: 'feedback', ref: feedback },
    ]);
    driver.produce('design', 'design-2');
    driver.decision('pass');
    const impl = driver.produce('impl', 'impl1');
    const repair = driver.produce('repair', 'repair1', 'fail');
    expect(driver.attempt('implement').bindings).toEqual(
      expect.arrayContaining([
        { consumerPort: 'repair', ref: repair },
        { consumerPort: 'feedback', ref: feedback },
      ]),
    );
    expect(driver.attempt('implement').bindings.some(binding => binding.ref.id === impl.id)).toBe(
      false,
    );
    const last = driver.produce('impl', 'impl2');
    driver.produce('repair', 'unused', 'pass');
    expect(driver.outputs().impl).toEqual(last);
    expect(
      Object.values(driver.facts.attempts).filter(attempt => attempt.nodeId === 'design'),
    ).toHaveLength(2);
  });
  test('M-D: repeat call frames and old bundle replay after child v2', () => {
    const template = callTemplate();
    const driver = new Driver(template.bundle);
    const firstRef = driver.produce('piece', 'a');
    const secondRef = driver.produce('piece', 'b');
    expect(driver.outputs()).toEqual({ first: firstRef, second: secondRef });
    expect(
      Object.values(driver.facts.frames).filter(
        frame => frame.graphDigest === computeGraphDigest(template.child),
      ),
    ).toHaveLength(2);
    expect(callTemplate(2).bundle.entry).not.toBe(template.bundle.entry);
    expect(applyEvents(null, driver.events)).toEqual(driver.facts);
  });
});

describe('Boundary and negative matrix', () => {
  test('T-01: all failures, baseline protection, absent optional incumbent', () => {
    const sourceDriver = trial();
    expect(sourceDriver.attempt('G').bindings).toEqual([]);
    for (let i = 1; i <= 4; i++) {
      runSearch(sourceDriver, i, 0, false);
    }
    expect(sourceDriver.facts.completedOutcome).toBe('no_valid_candidate');
    expect(sourceDriver.outputs()).toEqual({});
    const secondDriver = trial({ baseline: true });
    for (let i = 1; i <= 4; i++) {
      runSearch(secondDriver, i, 1);
    }
    expect(secondDriver.outputs().best?.id).toBe('baseline');
    expect(loop(secondDriver).incumbentIndex).toBe(0);
  });
  test('T-02: tie, last-iteration threshold, hard failure early stop with/without incumbent', () => {
    const sourceDriver = trial({ budget: 2 });
    const first = runSearch(sourceDriver, 1, 1);
    runSearch(sourceDriver, 2, 1);
    expect(sourceDriver.outputs().best).toEqual(first.candidate);
    const secondDriver = trial({ budget: 2, threshold: 2 });
    runSearch(secondDriver, 1, 1);
    const last = runSearch(secondDriver, 2, 2);
    expect(secondDriver.facts.completedOutcome).toBe('target_met');
    expect(secondDriver.outputs().best).toEqual(last.candidate);
    for (const hasIncumbent of [true, false]) {
      const thirdDriver = trial({ stop: true, threshold: 3 });
      if (hasIncumbent) {
        runSearch(thirdDriver, 1, 1);
      }
      runSearch(thirdDriver, 2, 5, false, { stop: true });
      expect(loop(thirdDriver).stopReason).toBe('early_stop');
      expect(thirdDriver.facts.completedOutcome).toBe(
        hasIncumbent ? 'completed_with_incumbent' : 'no_valid_candidate',
      );
    }
  });
  test.each([
    ['candidate', 'eval_candidate_mismatch'],
    ['spec', 'eval_spec_mismatch'],
    ['attribution', 'eval_attribution_mismatch'],
    ['evaluator', 'eval_attribution_mismatch'],
  ] as const)('T-03: mismatch %s releases lock before fatal termination', (mismatch, code) => {
    const driver = trial({ scope: 'repo' });
    runSearch(driver, 1, 1, true, { mismatch });
    expect(driver.facts).toMatchObject({ status: 'failed', terminationCode: code });
    expect(driver.facts.writeLocks).toStrictEqual({});
    const before = applyEvents(null, driver.events.slice(0, -driver.last.events.length));
    const first = driver.last.events[0]!;
    expect(first.kind).toBe('AttemptTransitioned');
    if (first.kind !== 'AttemptTransitioned') {
      throw new Error('Expected attempt transition');
    }
    expect(before.writeLocks).toStrictEqual({ repo: first.attemptId });
    expect(applyEvents(before, [first]).writeLocks).toStrictEqual({});
    expect(loop(driver).candidates).toHaveLength(0);
    expect(driver.last.events[0]).toMatchObject({
      kind: 'AttemptTransitioned',
      nextStatus: 'succeeded',
    });
    expect(driver.last.events.at(-1)).toMatchObject({ kind: 'RunTerminated', code });
    expect(driver.last.intents).toEqual([]);
  });
  test('T-03: EvalGate all seven reason codes and priority', () => {
    const candidate = artifact('C');
    const secondRef = report('b', candidate, null, null, 1);
    const proposed = report('p', candidate, null, null, 2);
    const verdict = (baseline: ArtifactRef, proposed: ArtifactRef) =>
      evaluateEvalGate(evalSpec, baseline, proposed).reasonCode;
    expect(verdict(candidate, proposed)).toBe('invalid_report');
    expect(
      verdict(
        secondRef,
        report('p', candidate, null, null, 2, false, { evalSpecDigest: 'changed' }),
      ),
    ).toBe('eval_spec_mismatch');
    expect(
      verdict(
        report('b', candidate, null, null, 1, false),
        report('p', candidate, null, null, 2, false),
      ),
    ).toBe('baseline_hard_gate_failed');
    expect(verdict(secondRef, report('p', candidate, null, null, 2, false))).toBe(
      'proposed_hard_gate_failed',
    );
    expect(verdict(secondRef, report('p', candidate, null, null, 2, true, { metrics: {} }))).toBe(
      'missing_metric',
    );
    expect(verdict(secondRef, report('p', candidate, null, null, 0.9))).toBe(
      'insufficient_improvement',
    );
    expect(verdict(secondRef, proposed)).toBe('improved');
    expect(
      evaluateEvalGate({ ...evalSpec, direction: 'minimize' }, proposed, secondRef),
    ).toMatchObject({
      decision: 'accept',
      delta: 1,
    });
  });
  test('T-04: gate rejection forwards exact feedback, old implementation isolated after outer abort', () => {
    const template = sddTemplate(3);
    const driver = new Driver(template.bundle, template.entryArtifacts);
    driver.produce('design', 'design1');
    driver.decision('pass');
    const oldImplementation = driver.produce('impl', 'old-impl');
    const feedback = artifact('feedback');
    abort(driver, loop(driver, 'sdd').iterations[0]!.frameInstanceId, feedback);
    const newFrame = driver.facts.frames[loop(driver, 'sdd').iterations[1]!.frameInstanceId]!;
    expect(newFrame.inputBindings).toEqual({ feedback });
    expect(newFrame.completedNodeOrder).toEqual([]);
    expect(Object.values(newFrame.inputBindings)).not.toContainEqual(oldImplementation);
    expect(driver.attempt('design').bindings).toEqual([
      { consumerPort: 'feedback', ref: feedback },
    ]);
    driver.produce('design', 'design2');
    const second = artifact('reject');
    driver.decision('reject', second);
    expect(driver.attempt('design').bindings).toEqual([{ consumerPort: 'feedback', ref: second }]);
    expect(loop(driver, 'sdd').startedIterations).toBe(3);
  });
  test('T-05: outer abort closes inner descendants in reverse order, one stop, stale callback', () => {
    const template = sddTemplate();
    const driver = new Driver(template.bundle, template.entryArtifacts);
    driver.produce('design', 'design1');
    driver.decision('pass');
    const attempt = driver.compile();
    const outer = loop(driver, 'sdd');
    const inner = loop(driver, 'implement');
    const feedback = artifact('abort-feedback');
    abort(driver, outer.iterations[0]!.frameInstanceId, feedback);
    expect(driver.last.intents.filter(intent => intent.kind === 'stop')).toHaveLength(1);
    expect(driver.last.intents.filter(intent => intent.kind === 'compile')).toHaveLength(1);
    expect(
      driver.last.events
        .filter(event => event.kind === 'FrameClosed')
        .map(event => event.frameInstanceId),
    ).toEqual([inner.iterations[0]!.frameInstanceId, outer.iterations[0]!.frameInstanceId]);
    expect(loop(driver, 'implement').status).toBe('cancelled');
    expect(loop(driver, 'sdd').startedIterations).toBe(2);
    expect(driver.attempt('design').bindings).toEqual([
      { consumerPort: 'feedback', ref: feedback },
    ]);
    expectRejected(
      driver,
      {
        kind: 'AttemptReported',
        id: 'late',
        attemptId: attempt.id,
        state: 'succeeded',
        outcome: 'ok',
        outputs: {},
      },
      'stale_attempt',
    );
    expect(driver.facts.writeLocks.repo).toBe(attempt.id);
  });
  test('T-06: staged lock, stale success cannot release, stopped wakes current waiter', () => {
    const template = searchTemplate({ scope: 'repo', budget: 4 });
    const driver = new Driver(template.bundle);
    driver.produce('candidate', 'C1');
    const attempt = driver.compile(driver.attempt('E'));
    expect(
      driver.last.events
        .filter(event => event.kind === 'AttemptTransitioned')
        .map(event => event.nextStatus),
    ).toEqual(['waiting_write_lock', 'running']);
    abort(driver, loop(driver).iterations[0]!.frameInstanceId);
    driver.produce('candidate', 'C2');
    const secondAttempt = driver.compile(driver.attempt('E'));
    expect(secondAttempt.status).toBe('waiting_write_lock');
    abort(driver, loop(driver).iterations[1]!.frameInstanceId);
    expect(driver.facts.attempts[secondAttempt.id]?.status).toBe('cancelled');
    driver.produce('candidate', 'C3');
    const thirdAttempt = driver.compile(driver.attempt('E'));
    expectRejected(
      driver,
      {
        id: 'late',
        kind: 'AttemptReported',
        state: 'succeeded',
        attemptId: attempt.id,
        outcome: 'ok',
        outputs: {},
      },
      'stale_attempt',
    );
    stop(driver, attempt);
    expect(driver.facts.writeLocks.repo).toBe(thirdAttempt.id);
    expect(driver.last.intents).toMatchObject([{ kind: 'start', attemptId: thirdAttempt.id }]);
  });
  test('T-07: pending compile abort and cancel, compile failed never starts', () => {
    const driver = trial();
    const attempt = driver.attempt();
    abort(driver, loop(driver).iterations[0]!.frameInstanceId);
    expect(driver.facts.attempts[attempt.id]?.status).toBe('cancelled');
    expect(driver.last.intents.map(intent => intent.kind)).toEqual(['compile']);
    const secondAttempt = driver.attempt();
    driver.signal({
      kind: 'AttemptReported',
      id: 'failure',
      attemptId: secondAttempt.id,
      state: 'compile_failed',
      error: 'bad',
    });
    expect(driver.last.intents).toEqual([]);
    cancel(driver);
    expect(driver.last.intents).toEqual([]);
    expectRejected(
      driver,
      {
        kind: 'AttemptReported',
        id: 'late',
        attemptId: attempt.id,
        state: 'compiled',
        compiledContext: envelope(attempt),
      },
      'stale_attempt',
    );
    const thirdDriver = trial();
    cancel(thirdDriver);
    expect(thirdDriver.last.intents).toEqual([]);
  });
  test('T-08: stopped accepted after cancelled Run without new starts', () => {
    const driver = trial({ scope: 'repo' });
    driver.produce('candidate', 'C1');
    const attempt = driver.compile(driver.attempt('E'));
    cancel(driver);
    expect(driver.facts.status).toBe('cancelled');
    expect(driver.facts.writeLocks.repo).toBe(attempt.id);
    stop(driver, attempt);
    expect(driver.facts.writeLocks).toEqual({});
    expect(driver.last.intents).toEqual([]);
  });
  test('T-09: gate idempotence before stale validation and new gate isolation', () => {
    const template = sddTemplate();
    const driver = new Driver(template.bundle, template.entryArtifacts);
    driver.produce('design', 'D1');
    const decision = driver.decision('reject', artifact('review'));
    const idSequence = driver.facts.idSeq;
    expect(driver.signal({ ...decision, id: 'different-transport' })).toMatchObject({
      outcome: { accepted: true },
      events: [],
      intents: [],
    });
    expect(driver.facts.idSeq).toBe(idSequence);
    expectRejected(driver, { ...decision, reason: 'changed' }, 'idempotency_conflict');
    driver.produce('design', 'D2');
    expectRejected(driver, { ...decision, decisionId: 'new-id' }, 'stale_gate');
  });
  test('T-10: retries preserve loop count and explicit waits for submit', () => {
    const driver = trial({ explicit: true });
    expect(driver.last.intents).toEqual([]);
    const submit: Signal = {
      kind: 'FlowRequested',
      id: 'submit',
      action: 'submit',
      actorId: 'tester',
      targetActivationId: current(driver, 'search').activationId,
    };
    driver.signal(submit);
    expect(driver.last.intents).toHaveLength(1);
    expectRejected(driver, submit, 'stale_activation');
    const attempt = driver.attempt();
    driver.signal({
      kind: 'AttemptReported',
      id: 'failure',
      attemptId: attempt.id,
      state: 'compile_failed',
      error: 'bad',
    });
    const retry = (attempt: Attempt) =>
      driver.signal({
        kind: 'FlowRequested',
        id: 'retry',
        action: 'retry_step',
        actorId: 'tester',
        targetActivationId: attempt.activationId,
        failedAttemptId: attempt.id,
      });
    retry(attempt);
    const secondAttempt = driver.compile();
    expect(secondAttempt.bindings).toEqual(attempt.bindings);
    driver.signal({
      kind: 'AttemptReported',
      id: 'failed',
      attemptId: secondAttempt.id,
      state: 'failed',
      error: 'technical',
    });
    retry(secondAttempt);
    expect(loop(driver).startedIterations).toBe(1);
    expect(Object.keys(driver.facts.attempts)).toHaveLength(3);
  });
  test('T-11: last abort outputs nothing; best evaluated preserves incumbent', () => {
    const template = sddTemplate(1);
    const sourceDriver = new Driver(template.bundle, template.entryArtifacts);
    abort(sourceDriver, loop(sourceDriver, 'sdd').iterations[0]!.frameInstanceId);
    expect(sourceDriver.facts.completedOutcome).toBe('aborted');
    expect(sourceDriver.outputs()).toEqual({});
    const secondDriver = trial({ budget: 2 });
    const thirdResult = runSearch(secondDriver, 1, 1);
    abort(secondDriver, loop(secondDriver).iterations[1]!.frameInstanceId);
    expect(secondDriver.facts.completedOutcome).toBe('completed_with_incumbent');
    expect(secondDriver.outputs().best).toEqual(thirdResult.candidate);

    const body = makeGraph(
      'summary',
      { generate: exec({ summary: textPort }) },
      [edge('generate', 'ok', 'again', true)],
      { again: { outputs: { summary: textPort } } },
    );
    const last: LoopNode = {
      kind: 'loop',
      bodyGraphDigest: computeGraphDigest(body),
      inputMap: {},
      carry: {},
      budget: { maxIterations: 1 },
      continueOutcomes: ['again'],
      stopOutcomes: [],
      selection: {
        kind: 'last_or_early_exit',
        outputMaps: { budget_exhausted: { summary: 'summary' } },
      },
    };
    const root = makeGraph(
      'summary-root',
      { loop: last },
      [
        edge('loop', 'budget_exhausted', 'normal', true),
        edge('loop', 'aborted_exhausted', 'aborted', true),
      ],
      { normal: { outputs: { summary: textPort } }, aborted: { outputs: {} } },
    );
    const scenarioDriver = new Driver(bundle(root, body));
    abort(scenarioDriver, loop(scenarioDriver, 'loop').iterations[0]!.frameInstanceId);
    expect(scenarioDriver.facts.completedOutcome).toBe('aborted');
    expect(scenarioDriver.outputs()).toEqual({});
    expect(loop(scenarioDriver, 'loop').outcome).toBe('aborted_exhausted');
  });
  test('T-12: checkpoint fork at call and loop graph outcome', () => {
    const template = callTemplate();
    const sourceDriver = new Driver(template.bundle);
    const ref = sourceDriver.produce('piece', 'a');
    expect(sourceDriver.checkpoint('work').nextTarget.kind).toBe('graph_outcome');
    const fork = sourceDriver.fork(template.bundle, 'work');
    expect(fork.outcome.accepted).toBe(true);
    const secondDriver = Driver.restore(fork);
    secondDriver.produce('piece', 'b');
    expect(secondDriver.outputs().first).toEqual(ref);
    const search = searchTemplate({ budget: 2 });
    const driver = new Driver(search.bundle);
    runSearch(driver, 1, 1);
    const forkedDriver = Driver.restore(driver.fork(search.bundle, 'E'));
    expect(loop(forkedDriver).startedIterations).toBe(2);
    expect(loop(forkedDriver).candidates).toHaveLength(1);
    expect(forkedDriver.attempt('G').status).toBe('pending_compile');
  });
  test('T-13: fork-of-fork retains original executed prefix and scoring rules', () => {
    const options = { router: true, budget: 3 };
    const template = searchTemplate(options);
    const sourceDriver = new Driver(template.bundle);
    sourceDriver.produce('candidate', 'C1');
    const secondDriver = Driver.restore(
      sourceDriver.fork(searchTemplate({ ...options, changeRouter: true }).bundle, 'G', 'r2'),
    );
    const evaluatorAttempt = secondDriver.compile();
    const candidate = evaluatorAttempt.bindings.find(
      binding => binding.consumerPort === 'candidate',
    )!.ref;
    const generator = Object.values(sourceDriver.facts.attempts).find(
      attempt => attempt.nodeId === 'G',
    )!;
    secondDriver.success(
      { report: report('R1', candidate, generator, evaluatorAttempt, 1) },
      'ok',
      evaluatorAttempt,
    );
    const same = searchTemplate({ ...options, changeRouter: true });
    const third = Driver.restore(secondDriver.fork(same.bundle, 'E', 'r3'));
    third.success({}, 'ok', third.attempt('C'));
    expect(third.facts.status).toBe('running');
    expect(loop(third).candidates[0]?.candidateRef).toStrictEqual(candidate);
    for (const options2 of [{ changeGenerator: true }, { changeSelection: true }]) {
      const result = secondDriver.fork(
        searchTemplate({ ...options, changeRouter: true, ...options2 }).bundle,
        'E',
        'r3',
      );
      expect(result.outcome).toMatchObject({ accepted: false, code: 'fork_prefix_incompatible' });
    }
  });
  test('T-14: prefix, invalid draft, lineage and terminal checkpoint rejections', () => {
    const graph = makeGraph(
      'fork',
      {
        A: exec({ a: textPort, b: textPort }),
        B: exec(
          {},
          { inputs: { a: { ...textPort, required: true }, b: { ...textPort, required: true } } },
        ),
      },
      [edge('A', 'ok', 'B'), edge('B', 'ok', 'done', true)],
    );
    const testBundle = bundle(graph);
    const driver = new Driver(testBundle);
    const attempt = driver.attempt();
    driver.success({ a: artifact('a', attempt.id), b: artifact('b', attempt.id) });
    const change = bundle({
      ...graph,
      nodes: {
        ...graph.nodes,
        A: { ...graph.nodes.A!, config: { changed: true } } as NonNullable<typeof graph.nodes.A>,
      },
    });
    expect(driver.fork(change, 'A').outcome).toMatchObject({
      accepted: false,
      code: 'fork_prefix_incompatible',
    });
    expect(driver.fork({ ...testBundle, bundleDigest: 'bad' }, 'A').outcome).toMatchObject({
      accepted: false,
      code: 'bundle_digest_mismatch',
    });
    const lineage = bundle({
      ...graph,
      nodes: {
        ...graph.nodes,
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
    });
    expect(validateBundle(lineage).valid).toBe(true);
    expect(driver.fork(lineage, 'A')).toMatchObject({
      outcome: { accepted: false, code: 'fork_input_incompatible' },
      diagnostics: [{ graphPath: [], nodeId: 'B', port: 'a' }],
    });
    driver.success();
    expect(driver.fork(testBundle, 'B').outcome).toMatchObject({
      accepted: false,
      code: 'fork_terminal_checkpoint',
    });
  });
  test('T-15: all-path joins, dead predecessor, explicit validation, optional shadow', () => {
    for (const options of [{}, { dead: true }]) {
      expect(validateBundle(diamond(options)).valid).toBe(true);
    }
    const missing = validateBundle(diamond({ missing: true, explicit: true }));
    expect(missing.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'missing_input_on_path', nodeId: 'join', port: 'value' }),
      ]),
    );
    expect(validateBundle(diamond({ shadow: true })).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'incompatible_port_type', nodeId: 'join', port: 'value' }),
      ]),
    );
  });
  test.each(Object.entries(badBundles()))('T-16: invalid bundle %s', (_name, testBundle) =>
    expect(validateBundle(testBundle).valid).toBe(false),
  );
});

describe('Additional exact edge checks', () => {
  test('T-05: abort closes open Gate before re-entering and checks feedback before any event', () => {
    const template = sddTemplate();
    const driver = new Driver(template.bundle, template.entryArtifacts);
    driver.produce('design', 'D');
    const frame = loop(driver, 'sdd').iterations[0]!.frameInstanceId;
    const gate = current(driver, 'review').gate!;
    const before = driver.facts;
    expect(abort(driver, frame, artifact('wrong', null, { kind: 'json' })).outcome).toMatchObject({
      accepted: false,
      code: 'invalid_feedback',
    });
    expect(driver.facts).toBe(before);
    abort(driver, frame, artifact('ok'));
    expect(driver.last.events[0]).toMatchObject({
      kind: 'GateClosed',
      gateInstanceId: gate.gateInstanceId,
    });
    expect(
      driver.facts.activations[
        Object.keys(before.activations).find(
          id => before.activations[id]?.gate?.gateInstanceId === gate.gateInstanceId,
        )!
      ]?.gate?.status,
    ).toBe('cancelled');
    expect(driver.last.intents.filter(intent => intent.kind === 'compile')).toHaveLength(1);
  });
  test('T-06: synthetic multi-waiter projection selects by scope and createdSeq, not dictionary order', () => {
    const driver = trial({ scope: 'repo', budget: 3 });
    driver.produce('candidate', 'C1');
    const stopping = driver.compile(driver.attempt('E'));
    abort(driver, loop(driver).iterations[0]!.frameInstanceId);
    driver.produce('candidate', 'C2');
    const waiting = driver.compile(driver.attempt('E'));
    if (waiting.status !== 'waiting_write_lock') {
      throw new Error('Expected waiting attempt');
    }
    // The serial IR normally has one active leaf. Build an explicit queue projection
    // to exercise the phase-2 arbitration invariant with multiple eligible waiters.
    const templateFrame = driver.facts.frames[waiting.frameInstanceId]!;
    const templateActivation = driver.facts.activations[waiting.activationId]!;
    const frames = { ...driver.facts.frames };
    const activations = { ...driver.facts.activations };
    const attempts = { ...driver.facts.attempts };
    let idSequence = driver.facts.idSeq;
    const add = (scope: string, createdSeq: number, valid = true) => {
      const frameInstanceId = `run:frame:${++idSequence}`;
      const activationId = `run:activation:${++idSequence}`;
      const id = `run:attempt:${++idSequence}`;
      frames[frameInstanceId] = {
        ...templateFrame,
        frameInstanceId,
        currentActivationId: activationId,
      };
      activations[activationId] = {
        ...templateActivation,
        activationId,
        frameInstanceId,
        currentAttemptId: valid ? id : 'stale',
      };
      attempts[id] = {
        ...waiting,
        id,
        frameInstanceId,
        activationId,
        writeScope: scope,
        createdSeq,
      };
      return id;
    };
    const later = add('repo', waiting.createdSeq + 1);
    const other = add('aaa', waiting.createdSeq + 2);
    add('repo', waiting.createdSeq - 1, false);
    const facts: RunFactsProjection = {
      ...driver.facts,
      frames,
      activations,
      attempts: Object.fromEntries(Object.entries(attempts).reverse()),
      idSeq: idSequence,
    };
    const result = advance(
      facts,
      { kind: 'AttemptReported', id: 'stop', state: 'stopped', attemptId: stopping.id },
      now,
    );
    expect(
      result.intents.map(intent => (intent.kind === 'start' ? intent.attemptId : 'unexpected')),
    ).toEqual([other, waiting.id]);
    const next = applyEvents(facts, result.events);
    expect(next.writeLocks).toEqual({ aaa: other, repo: waiting.id });
    expect(next.attempts[later]?.status).toBe('waiting_write_lock');
  });
  test('T-16: distinct static rejection codes, including required carry at every continuation', () => {
    const expected: Record<string, string> = {
      digest: 'graph_digest_mismatch',
      bundleDigest: 'bundle_digest_mismatch',
      cycle: 'graph_cycle',
      recursive: 'recursive_graph',
      deep: 'nesting_depth_exceeded',
      missingEdge: 'invalid_outcome_edge',
      extraEdge: 'invalid_outcome_edge',
      overlap: 'overlapping_loop_inputs',
      requiredInjection: 'invalid_loop_input',
      reserved: 'invalid_loop_outcomes',
      budget: 'invalid_loop_budget',
      emptyMetric: 'invalid_selection',
      carryWithoutSeed: 'invalid_loop_carry',
    };
    for (const [name, testBundle] of Object.entries(badBundles())) {
      expect(validateBundle(testBundle).diagnostics.map(diagnostic => diagnostic.code)).toContain(
        expected[name],
      );
    }
    const body = makeGraph(
      'carry',
      {
        step: exec(
          { state: textPort },
          { inputs: { seed: { ...textPort, required: true } }, outcomes: ['a', 'b'] },
        ),
      },
      [edge('step', 'a', 'a', true), edge('step', 'b', 'b', true)],
      { a: { outputs: { state: textPort } }, b: { outputs: { state: textPort } } },
      { seed: textPort },
    );
    const node: LoopNode = {
      kind: 'loop',
      bodyGraphDigest: computeGraphDigest(body),
      inputMap: {},
      carry: { seed: { initialFromParentPort: 'initial', fromBodyOutputPort: { a: 'state' } } },
      budget: { maxIterations: 2 },
      continueOutcomes: ['a', 'b'],
      stopOutcomes: [],
      selection: { kind: 'last_or_early_exit', outputMaps: { budget_exhausted: {} } },
    };
    const root = makeGraph(
      'root',
      { loop: node },
      [
        edge('loop', 'budget_exhausted', 'done', true),
        edge('loop', 'aborted_exhausted', 'done', true),
      ],
      { done: { outputs: {} } },
      { initial: textPort },
    );
    expect(validateBundle(bundle(root, body)).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'missing_input_on_path', port: 'seed' }),
      ]),
    );
    const fixed = {
      ...node,
      carry: { seed: { ...node.carry.seed, fromBodyOutputPort: { a: 'state', b: 'state' } } },
    };
    expect(validateBundle(bundle({ ...root, nodes: { loop: fixed } }, body)).valid).toBe(true);
  });
});
