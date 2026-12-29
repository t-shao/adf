import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { context, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  assessStrategy,
  BlobStore,
  MemoryHost,
  type MemoryObservation,
  type ProjectMemory,
  type RsiRequest,
  type StrategyRule,
  type WorkflowRule,
  withMemory,
} from '../src/host/index.js';
import { syntheticHoldout, syntheticPair } from './fixtures/rsi.js';

const scope = { workflow: 'compiler-opt', role: 'generate', topics: ['histogram'] };
const base: ExecStepNode = {
  kind: 'exec',
  runner: { id: 'codex', version: 1 },
  activationMode: 'explicit',
  inputs: {},
  outputs: {},
  outcomes: ['ok'],
  config: {
    promptRef: { id: 'optimize', kind: 'prompt', version: 3, digest: digest('original') },
    sandbox: 'workspace-write',
    model: 'synthetic-non-os',
  },
};
const target = {
  workflow: scope.workflow,
  role: scope.role,
  node: withMemory(base, { topics: scope.topics }),
};
const rule: StrategyRule = {
  strategy: 'stripes',
  minTasks: 2,
  minTrials: 1,
  minCandidatesPerTask: 2,
  metric: 'time',
  direction: 'minimize',
  trialThreshold: 10,
  medianThreshold: 8,
};
const decision = { owner: 'synthetic-owner', reason: 'Reviewed exact comparison and asset' };
const change = {
  kind: 'prompt' as const,
  text: 'For long hot histograms consider striped counters.',
};
const skill = {
  kind: 'skill' as const,
  id: 'check-bounds',
  text: '---\nname: check-bounds\ndescription: Review counter bounds\n---\nCheck overflow first.\n',
};
const request: RsiRequest = {
  target,
  topics: scope.topics,
  change,
  basis: rule,
  summary: 'Try striped counters',
  holdouts: [
    syntheticHoldout(),
    { ...syntheticHoldout('quality'), memoryDigest: digest('same snapshot') },
  ],
};

function observation(index: number, time = 7): MemoryObservation {
  const task = Math.floor(index / 2);
  return {
    ...scope,
    runId: `run-${index}`,
    attemptId: `check-${index}`,
    partition: 'development',
    fact: 'Untrusted prose must not appear in a release.',
    summary: 'Measured',
    taskDigest: digest(['task', task]),
    reportDigest: digest(['report', index]),
    implementation: {
      strategies: ['stripes'],
      candidateDigest: digest(['candidate', index]),
      generatorEnvelopeDigest: digest(['generator', index]),
      evalSpecDigest: digest(['spec', task]),
      measurement: { metric: 'time', direction: 'minimize', hardPassed: true, value: time },
    },
  };
}

let project: ProjectMemory;
let directory: string;
let ids: string[];

function open() {
  return MemoryHost.open({
    project: 'rsi',
    directory,
    topics: ['histogram', 'sort'],
    sources: [
      {
        workflow: scope.workflow,
        role: scope.role,
        ports: ['candidate'],
        includeEvaluation: true as const,
      },
    ],
    strategyMetrics: ['stripes'],
  });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-rsi-'));
  project = open();
  ids = [];
  for (let index = 0; index < 4; index++) ids.push(await project.observe(observation(index)));
});

afterEach(() => {
  project.close();
  rmSync(directory, { recursive: true, force: true });
});

function reviewed(input = request) {
  const { rsi } = project;
  // Each different candidate or release gets a fresh independent final panel.
  const round = rsi.history(input.target).filter(entry => entry.kind === 'proposal').length;
  const holdouts =
    round === 0 || input.holdouts !== request.holdouts
      ? input.holdouts
      : request.holdouts.map((_, index) => syntheticHoldout(`panel-${round}-${index}`));
  const draft = rsi.propose({ ...input, holdouts });
  const pairs = draft.tests.map(test => syntheticPair(test));
  const review = rsi.review(draft.id, pairs);
  return { draft, pairs, review };
}

it('separates the owner timeline from reusable development trials, including after recovery', async () => {
  const { rsi } = project;
  const before = rsi.developmentHistory(scope);
  expect(before).toHaveLength(4);
  expect(rsi.developmentHistory(scope, 1)).toEqual(before.slice(0, 1));
  expect(() => rsi.developmentHistory(scope, 101)).toThrow(/limit/);
  const draft = rsi.propose(request);
  const reject = rsi.review(
    draft.id,
    draft.tests.map(test => syntheticPair(test, 11)),
  );
  expect(reject.verdict).toBe('reject');
  expect(rsi.propose(request).id).toBe(draft.id);
  expect(() =>
    rsi.propose({ ...request, summary: 'New title', holdouts: [syntheticHoldout('another')] }),
  ).toThrow(/Repeated rejected/);
  const { review } = reviewed({ ...request, change: skill, holdouts: [syntheticHoldout('fresh')] });
  const published = rsi.publish(review.id, decision);
  rsi.rollback(published.id, decision);
  project.close();
  project = open();
  const restored = project.rsi;
  expect(restored.timeline(target).map(entry => entry.kind)).toEqual([
    'rollback',
    'publish',
    'review',
    'proposal',
    'review',
    'proposal',
  ]);
  expect(restored.timeline({ ...target, contractDigest: digest('new evaluation') })).toEqual([]);
  expect(restored.developmentHistory(scope)).toEqual(before);
  expect(JSON.stringify(before)).not.toContain(draft.tests[0]!.taskDigest);
  expect(
    restored.developmentHistory({ ...scope, contractDigest: digest('new evaluation') }),
  ).toEqual([]);
  project.retract(ids[0]!, 'Invalid input');
  expect(restored.developmentHistory(scope)).toHaveLength(3);
});

it('reserves an exact preview and protects a workbench plan against changed evidence or holdouts', async () => {
  const { rsi } = project;
  const before = rsi.preview(request);
  if (!before.eligible) throw new Error(before.reason);
  expect(rsi.history(target)).toEqual([]);
  const reservation = { preview: before.token, planId: digest('plan') };
  const draft = rsi.propose(request, reservation);
  expect(rsi.propose(request, reservation)).toEqual(draft);
  expect(draft.planId).toBe(reservation.planId);
  expect(() =>
    rsi.propose({ ...request, holdouts: [syntheticHoldout('changed')] }, reservation),
  ).toThrow();
  expect(() => rsi.propose({ ...request, change: skill }, reservation)).toThrow(/Stale/);
  await project.observe(observation(4));
  expect(rsi.preview(request)).toMatchObject({ eligible: false, reason: 'insufficient_coverage' });
  await project.observe(observation(5));
  expect(() => rsi.propose(request, reservation)).toThrow(/Stale/);
  expect(rsi.history(target)).toHaveLength(1);
});

it('deduplicates feedback, freezes a shared snapshot and publishes only one competing review across processes', async () => {
  const policy = {
    project: 'rsi',
    directory,
    topics: ['histogram', 'sort'],
    sources: [
      {
        workflow: scope.workflow,
        role: scope.role,
        ports: ['candidate'],
        includeEvaluation: true as const,
      },
    ],
    strategyMetrics: ['stripes'],
  };
  const fact = {
    ...scope,
    partition: 'development',
    runId: 'new',
    reportDigest: digest('new report'),
    taskDigest: digest('new task'),
    summary: 'another result',
    fact: 'additional feedback',
  };
  const frozen = { workflow: scope.workflow, runId: 'initial', roles: { generate: target.node } };
  const blobs = new BlobStore(join(directory, 'frozen'));
  const first = await project.freeze(frozen, blobs);
  const reviews = [reviewed().review.id, reviewed({ ...request, change: skill }).review.id];
  const children = reviews.map(() =>
    spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { MemoryHost, BlobStore } from '@adf/runtime/host';
    const project=MemoryHost.open(${JSON.stringify(policy)});
    process.send('ready');
    process.once('message',async ({fact,freeze,review,owner,run})=>{
      const id=await project.observe(fact);
      const snapshot=await project.freeze(freeze,new BlobStore(run));
      let outcome;
      try {
        outcome=project.rsi.publish(review,owner).id;
      } catch (error) {
        outcome=error.message;
      }
      project.close();
      process.send({id,manifest:snapshot.manifest,outcome});
      process.disconnect();
    });
  `,
      ],
      { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
    ),
  );
  try {
    const exits = children.map(child => once(child, 'exit'));
    await Promise.all(children.map(child => once(child, 'message')));
    const reports = children.map(child => once(child, 'message'));
    for (const [index, child] of children.entries()) {
      child.send({
        fact,
        freeze: { ...frozen, runId: 'shared' },
        review: reviews[index],
        owner: decision,
        run: join(directory, `run-${index}`),
      });
    }
    type Result = { id: string; manifest: unknown; outcome: string };
    const [[left], [right]] = (await Promise.all(reports)) as [[Result], [Result]];
    expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0]);
    expect(left.id).toBe(right.id);
    expect(project.exportDevelopment(scope).documents).toHaveLength(5);
    expect(left.manifest).toEqual(right.manifest);
    expect((await project.freeze(frozen, blobs)).manifest).toEqual(first.manifest);
    expect(first.preview('generate')).not.toContain(fact.fact);
    expect(
      (await project.freeze({ ...frozen, runId: 'shared' }, blobs)).preview('generate'),
    ).toContain(fact.fact);
    const head = project.rsi.select(target, 'stable');
    expect([left.outcome, right.outcome].sort()).toEqual(
      [head.releaseId, 'Stale RSI proposal'].sort(),
    );
    expect(project.rsi.history(target).filter(entry => entry.kind === 'publish')).toHaveLength(1);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
}, 30000);

const ruleCode: WorkflowRule = {
  id: 'repair-more',
  revision: digest('repair-rule-module-v1'),
  allowFailedBaseline: true,
  evaluate(pairs) {
    if (
      pairs.some(
        item =>
          !Object.isFrozen(item.baseline.metrics) ||
          'report' in item ||
          Object.keys(item.baseline.metrics).length,
      )
    )
      throw new Error('unexpected evidence');
    return pairs.some(item => !item.baseline.passed && item.proposed.passed)
      ? { decision: 'accept', reason: 'new_repair' }
      : { decision: 'reject', reason: 'no_improvement' };
  },
};

function withRule(code: WorkflowRule) {
  const gate = project.rsi.registerRule(target, code);
  return {
    ...request,
    holdouts: request.holdouts.map(test => ({
      ...test,
      gate: { ...gate, evalSpecDigest: test.gate.evalSpecDigest },
    })),
  };
}

it('pins a trusted workflow rule across process restarts and verifies the whole roster before invoking it', () => {
  const input = withRule(ruleCode);
  const draft = project.rsi.propose(input);
  const [first, second] = draft.tests;
  const left = syntheticPair(first!, 8, true, 99, { baselineFailure: 'correctness_failed' });
  const right = syntheticPair(second!, 8, true, 99, {});
  expect(() => project.rsi.review(draft.id, [left])).toThrow(/Incomplete/);
  expect(() => project.rsi.review(draft.id, [left, left])).toThrow(/checkpoint/);
  expect(() => project.rsi.review(draft.id, [right, left])).toThrow(/checkpoint/);
  expect(() =>
    project.rsi.review(draft.id, [
      left,
      {
        ...right,
        proposed: {
          ...right.proposed,
          variantDigest: right.baseline.variantDigest,
        },
      },
    ]),
  ).toThrow(/frozen/);
  const review = project.rsi.review(draft.id, [left, right]);
  expect(review.verdict).toBe('requires_owner_review');
  expect(review.impact).toEqual({ baselinePassed: 1, proposedPassed: 2 });
  expect(review.results.map(item => item.reason)).toEqual(['new_repair', 'new_repair']);
  project.close();
  project = open();
  project.rsi.registerRule(target, {
    ...ruleCode,
    evaluate: () => ({ decision: 'reject', reason: 'changed' }),
  });
  expect(() => project.rsi.publish(review.id, decision)).toThrow(/changed trusted/);
  project.rsi.registerRule(target, ruleCode);
  expect(project.rsi.publish(review.id, decision).active).toBe(draft.id);
});

it('does not mix numeric gates, code revisions, extra verdicts or other targets', () => {
  const first = withRule(ruleCode).holdouts[0]!;
  const second = withRule({ ...ruleCode, revision: digest('v2') }).holdouts[1]!;
  for (const other of [
    request.holdouts[0]!,
    second,
    { ...second, gate: { ...first.gate, decision: 'accept' } },
  ])
    expect(() => project.rsi.propose({ ...request, holdouts: [first, other] })).toThrow(
      /one workflow rule/,
    );
  const missing = { ...first, gate: { ...first.gate, rule: digest('not-registered') } };
  expect(() => project.rsi.propose({ ...request, holdouts: [missing] })).toThrow(/trusted/);
  expect(() =>
    project.rsi.propose({ ...request, target: { ...target, role: 'fix' }, holdouts: [first] }),
  ).toThrow(/trusted/);
  expect(project.rsi.history(target)).toEqual([]);
});

it.each([
  ['proposed_hard_gate_failed', false, 'correctness_failed'],
  ['baseline_hard_gate_failed', true, 'timeout'],
  ['missing_metric', true, 'correctness_failed'],
  ['rule_error', true, 'correctness_failed'],
  ['no_improvement', true, undefined],
] as const)(
  'blocks publication on %s despite manual approval',
  (reason, passed, baselineFailure) => {
    const input = withRule({
      ...ruleCode,
      ...(reason === 'missing_metric' ? { requiredMetrics: ['latency'] } : {}),
      ...(reason === 'rule_error'
        ? {
            evaluate: () => {
              throw new Error('private case contents');
            },
          }
        : {}),
    });
    const { rsi } = project;
    const draft = rsi.propose(input);
    const pairs = draft.tests.map(test =>
      syntheticPair(test, 8, passed, 99, baselineFailure ? { baselineFailure } : {}),
    );
    const review = rsi.review(draft.id, pairs);
    expect(review.verdict).toBe('reject');
    expect(review.results[0]?.reason).toBe(reason);
    expect(JSON.stringify(review)).not.toContain('private case contents');
    expect(() => rsi.publish(review.id, decision)).toThrow(/did not pass/);
  },
);

it('keeps stable, explicit and legacy pins separate, revokes aliases and skips revoked rollback destinations', () => {
  const { rsi } = project;
  const first = reviewed();
  expect(() => rsi.select(target, 'stable')).toThrow(/inactive/);
  expect(() => rsi.select(target, { version: first.draft.id })).toThrow(/Invalid/);
  const old = rsi.publish(first.review.id, decision);
  const next = reviewed({ ...request, change: skill });
  const latest = rsi.publish(next.review.id, decision);
  expect(rsi.select(target, 'stable').releaseId).toBe(latest.id);
  expect(rsi.select(target, { version: old.id }).texts).toEqual([change.text]);
  expect(() => rsi.select({ ...target, role: 'other' }, { version: old.id })).toThrow(/Invalid/);
  expect(() => rsi.resolve(target, old.id)).toThrow(/inactive/);
  const prior = rsi.rollback(latest.id, decision);
  expect(rsi.select(target, 'stable').texts).toEqual([change.text]);
  expect(() => rsi.revoke(old.id, decision)).toThrow(/stable/);
  expect(() => rsi.revoke(old.id, decision, old.id)).toThrow(/stable/);
  const pending = reviewed({ ...request, change: skill });
  const revoked = rsi.revoke(old.id, decision, prior.id);
  expect(() => rsi.publish(pending.review.id, decision)).toThrow(/Revoked/);
  expect(() => rsi.review(pending.draft.id, pending.pairs)).toThrow(/Revoked/);
  expect(rsi.revoke(old.id, decision, prior.id)).toEqual(revoked);
  expect(() => rsi.resolve(target, prior.id)).toThrow(/Revoked/);
  expect(() => rsi.select(target, { version: old.id })).toThrow(/Revoked/);
  expect(() => rsi.select(target, 'stable')).toThrow(/Revoked/);
  expect(rsi.select(target, { version: latest.id }).releaseId).toBe(latest.id);
  expect(() =>
    rsi.selectAll([
      { target, selector: { version: latest.id } },
      { target, selector: 'stable' },
    ]),
  ).toThrow(/Revoked/);
  expect(rsi.rollback(prior.id, decision).active).toBeNull();
  expect(rsi.select(target, 'stable').texts).toEqual([]);
  expect(rsi.inspect(revoked.id)).toEqual(revoked);
});

it('never resurrects revoked historical versions on rollback', () => {
  const { rsi } = project;
  const original = rsi.publish(reviewed().review.id, decision);
  const release = rsi.publish(reviewed({ ...request, change: skill }).review.id, decision);
  rsi.revoke(original.id, decision);
  expect(() => rsi.select(target, { version: original.id })).toThrow(/Revoked/);
  expect(rsi.select(target, 'stable').releaseId).toBe(release.id);
  expect(rsi.rollback(release.id, decision).active).toBeNull();
});

it('keeps outcome telemetry separate from the owner journal and holdout reports', async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  tracing.register();
  try {
    const { rsi } = project;
    rsi.assess(scope, rule);
    const { review } = reviewed();
    const release = rsi.publish(review.id, decision);
    rsi.resolve(target, release.id);
    rsi.rollback(release.id, decision);
    expect(() => rsi.resolve(target, release.id)).toThrow(/inactive/);
    await tracing.forceFlush();
    const spans = exporter.getFinishedSpans().filter(span => span.name === 'adf.rsi');
    expect(spans.map(span => span.attributes)).toEqual([
      { 'adf.stage': 'assess', 'adf.outcome': 'eligible' },
      { 'adf.stage': 'propose' },
      { 'adf.stage': 'review', 'adf.outcome': 'requires_owner_review' },
      { 'adf.stage': 'publish' },
      { 'adf.stage': 'resolve' },
      { 'adf.stage': 'rollback' },
      { 'adf.stage': 'resolve', 'adf.outcome': 'failed' },
    ]);
    expect(spans.flatMap(span => span.events)).toEqual([]);
  } finally {
    await tracing.shutdown();
    trace.disable();
    context.disable();
  }
});

it('pins the exact tested overlays, survives restart and rolls back through prior approved versions', () => {
  expect(project.rsi.assess(scope, rule)).toMatchObject({
    eligible: true,
    support: expect.any(Array),
  });
  const { draft, review, pairs } = reviewed();
  const batch = project.exportDevelopment(scope);
  expect(draft.evidenceDigest).toBe(digest(batch.documents));
  expect(draft.documentIds).toEqual(batch.documents.map(item => digest(item.document)));
  const variants = project.rsi.variants(target, draft.id);
  expect(variants.baseline.node).toEqual(target.node);
  expect(variants.proposed.texts).toEqual([change.text]);
  expect(draft.tests[0]?.proposal).toMatchObject({
    evidenceRunIds: ['run-3', 'run-2', 'run-1', 'run-0'],
    baselineBundleDigest: digest(target.node),
    proposedBundleDigest: digest(variants.proposed.node),
  });
  expect(review.verdict).toBe('requires_owner_review');
  expect(project.rsi.propose(request)).toEqual(draft);
  expect(project.rsi.review(draft.id, pairs)).toEqual(review);
  expect(() => project.rsi.resolve(target, draft.id)).toThrow(/inactive/);
  expect(() => project.rsi.publish(draft.id, decision)).toThrow(/did not pass/);
  expect(() => project.rsi.publish(review.id, { ...decision, owner: '' })).toThrow(/approval/);
  expect(JSON.stringify({ draft, review })).not.toContain('Untrusted prose');
  project.close();
  project = open();
  const { rsi } = project;
  expect(rsi.inspect(review.id)).toEqual(review);
  const release = rsi.publish(review.id, decision);
  expect(rsi.publish(review.id, decision)).toEqual(release);
  expect(() => rsi.publish(review.id, { ...decision, owner: 'other' })).toThrow(/Stale/);
  const first = rsi.resolve(target, release.id);
  expect(first).toEqual(variants.proposed);
  expect(first.node.config.promptRef).toMatchObject({ id: 'optimize', version: 4 });
  const approved = reviewed({ ...request, change: skill });
  expect(rsi.variants(target, approved.draft.id).baseline).toEqual(first);
  const second = rsi.publish(approved.review.id, decision);
  const revision = rsi.resolve(target, second.id);
  expect(revision.texts).toEqual([change.text, skill.text]);
  expect(revision.node.config).toEqual({
    ...first.node.config,
    skills: [
      { id: skill.id, version: 2, mode: 'required', kind: 'skill', digest: expect.any(String) },
    ],
  });
  expect(() => rsi.rollback(release.id, decision)).toThrow(/active/);
  expect(() => rsi.resolve(target, release.id)).toThrow(/inactive/);
  expect(() => rsi.resolve({ ...target, role: 'fix' }, second.id)).toThrow(/inactive/);
  expect(() => rsi.resolve({ ...target, node: base }, second.id)).toThrow(/inactive/);
  const back = rsi.rollback(second.id, decision);
  expect(rsi.rollback(second.id, decision)).toEqual(back);
  expect(() => rsi.rollback(second.id, { ...decision, owner: 'other' })).toThrow(/active/);
  expect(rsi.resolve(target, back.id)).toEqual(first);
  const original = rsi.rollback(back.id, decision);
  expect(rsi.resolve(target, original.id)).toEqual(variants.baseline);
  expect(() => rsi.rollback(original.id, decision)).toThrow(/active/);
  expect(() => rsi.publish(review.id, decision)).toThrow(/Stale/);
  expect(rsi.history(target).map(item => item.kind)).toEqual([
    'rollback',
    'rollback',
    'publish',
    'review',
    'proposal',
    'publish',
    'review',
    'proposal',
  ]);
});

it.each([
  [12, true, 99, 'insufficient_improvement'],
  [1, false, 99, 'proposed_hard_gate_failed'],
  [1, true, 97, 'metric_limit_failed'],
] as const)(
  'locks a rejection and never lets a good pair hide a bad one (%s, %s, %s)',
  (cost, hardPassed, quality, reason) => {
    const { rsi } = project;
    const draft = rsi.propose(request);
    const good = draft.tests.map(test => syntheticPair(test));
    const bad = [good[0]!, syntheticPair(draft.tests[1]!, cost, hardPassed, quality)];
    const review = rsi.review(draft.id, bad);
    expect(review).toMatchObject({ verdict: 'reject' });
    expect(review.results[1]?.reason).toBe(reason);
    expect(() => rsi.publish(review.id, decision)).toThrow(/did not pass/);
    expect(() => rsi.review(draft.id, good)).toThrow(/final review/);
    expect(rsi.history(target)).toHaveLength(2);
  },
);

it('does not infer a gain from measurements that failed the hard gate', () => {
  const { rsi } = project;
  const proposal = rsi.propose(request);
  const pairs = proposal.tests.map(test => syntheticPair(test, 1, false));
  expect(rsi.review(proposal.id, pairs).impact).toEqual({ baselinePassed: 2, proposedPassed: 0 });
});

it('only summarizes verified comparisons, including ties and regressions', () => {
  const { rsi } = project;
  const draft = rsi.propose(request);
  const pairs = draft.tests.map((test, index) => syntheticPair(test, index === 0 ? 10 : 11));
  const review = rsi.review(draft.id, pairs);
  expect(review.verdict).toBe('reject');
  expect(review.impact).toEqual({
    baselinePassed: 2,
    proposedPassed: 2,
    changes: { improved: 0, tied: 1, regressed: 1, measured: 2, meanGain: -0.05 },
  });
});

it('replays an existing v1 review without changing the ID approved by the owner', () => {
  const { draft, pairs, review } = reviewed();
  const { id, impact, ...legacy } = review;
  expect(impact).toMatchObject({ changes: { improved: 2, meanGain: 0.2 } });
  const original = digest(['adf.rsi/v1', legacy]);
  const db = new DatabaseSync(join(directory, 'memory.sqlite'));
  try {
    db.prepare('UPDATE rsi_events SET id=?, body=? WHERE id=?').run(
      original,
      JSON.stringify(legacy),
      id,
    );
  } finally {
    db.close();
  }
  expect(project.rsi.review(draft.id, pairs)).toEqual({ ...legacy, id: original });
  expect(project.rsi.publish(original, decision).active).toBe(draft.id);
});

it('checks the stored facts again before releasing reviewed text', () => {
  const { review } = reviewed();
  const db = new DatabaseSync(join(directory, 'memory.sqlite'));
  try {
    db.prepare("UPDATE feedback SET body=json_set(body,'$.fact','swapped') WHERE id=?").run(
      ids[0]!,
    );
  } finally {
    db.close();
  }
  expect(() => project.rsi.assess(scope, rule)).toThrow(/Invalid development document/);
  expect(() => project.rsi.publish(review.id, decision)).toThrow(/Invalid development document/);
  expect(project.rsi.history(target)).toHaveLength(2);
});

it('rejects a valid but cherry-picked export against the preregistered candidates', async () => {
  const criteria = { ...scope, project: 'rsi', rule };
  const successes = project.exportDevelopment(scope);
  expect(assessStrategy(criteria, successes)).toEqual(project.rsi.assess(scope, rule));
  const planned = [0, 1, 2, 3, 4].map(index => {
    const { runId, taskDigest, implementation } = observation(index);
    return {
      runId,
      taskDigest: taskDigest!,
      candidate: implementation!.candidateDigest,
      evalSpecDigest: implementation!.evalSpecDigest,
    };
  });
  await project.observe(observation(4, 12));
  const full = project.exportDevelopment(scope);
  expect(assessStrategy(criteria, full, planned)).toEqual({
    eligible: false,
    reason: 'negative_or_missing_result',
  });
  expect(assessStrategy(criteria, successes, planned)).toEqual({
    eligible: false,
    reason: 'incomplete_trials',
  });
  expect(() => assessStrategy(criteria, { ...successes, digest: full.digest }, planned)).toThrow(
    /Invalid development export/,
  );
});

it('exports overlapping topics but nominates only the exact context, preserving canonical hashes', async () => {
  const exact = project.exportDevelopment(scope);
  const related = { ...scope, topics: ['sort'] };
  expect(project.exportDevelopment(related).digest).toBe(digest([]));
  await project.observe({
    ...observation(12, 13),
    topics: ['sort', 'histogram'],
    fact: '另一种场景中的反例。',
  });
  const combined = project.exportDevelopment(scope);
  expect(combined.documents).toHaveLength(5);
  expect(combined.digest).toBe(digest(combined.documents));
  expect(project.rsi.propose(request).evidenceDigest).toBe(exact.digest);
  expect(project.rsi.assess({ ...scope, topics: ['sort', 'histogram'] }, rule)).toEqual({
    eligible: false,
    reason: 'negative_or_missing_result',
  });
});

it('scopes worker attempts by project run and still rejects reused evidence', async () => {
  const repeated = { ...observation(5), attemptId: observation(4).attemptId! };
  await project.observe(observation(4));
  await project.observe(repeated);
  expect(project.rsi.assess(scope, rule).eligible).toBe(true);
  await expect(project.observe({ ...repeated, reportDigest: digest('conflict') })).rejects.toThrow(
    /Conflicting feedback/,
  );
  await project.observe({ ...observation(6), reportDigest: repeated.reportDigest });
  expect(project.rsi.assess(scope, rule)).toEqual({ eligible: false, reason: 'duplicate_report' });
});

it('keeps the exact proposal and review across new corroborating measurements', async () => {
  const { rsi } = project;
  const draft = rsi.propose(request);
  const other = open();
  try {
    const confirm = (index: number) =>
      other.observe({
        ...observation(0),
        runId: `later-${index}`,
        reportDigest: digest(['later', index]),
      });
    await confirm(1);
    expect(rsi.variants(target, draft.id).tests).toEqual(draft.tests);
    const review = rsi.review(
      draft.id,
      draft.tests.map(test => syntheticPair(test)),
    );
    await confirm(2);
    const release = rsi.publish(review.id, decision);
    expect(release.active).toBe(draft.id);
    expect(rsi.inspect(draft.id)).toEqual(draft);
    expect(project.exportDevelopment(scope).documents).toHaveLength(draft.documentIds.length + 2);
  } finally {
    other.close();
  }
});

it('cannot substitute a fresh successful trial for a pinned one or reinterpret new prose', async () => {
  const measured = reviewed();
  const hypothesis = reviewed({ ...request, basis: 'observations' });
  await project.observe({
    ...observation(0),
    runId: 'replacement',
    reportDigest: digest('fresh receipt'),
  });
  expect(() => project.rsi.publish(hypothesis.review.id, decision)).toThrow(/changed/);
  project.retract(ids[0]!, 'original instrument uncalibrated');
  expect(project.rsi.assess(scope, rule).eligible).toBe(true);
  expect(() => project.rsi.publish(measured.review.id, decision)).toThrow(/changed/);
});

it('imports consumed v1 final tasks before new feedback without changing approved identities', async () => {
  const { draft, review, pairs } = reviewed();
  project.close();
  // Recreate the pre-index layout only in this test's disposable project.
  const db = new DatabaseSync(join(directory, 'memory.sqlite'));
  try {
    db.exec('DROP TABLE rsi_samples');
  } finally {
    db.close();
  }
  project = open();
  await expect(
    project.observe({ ...observation(12), taskDigest: draft.tests[0]!.taskDigest }),
  ).rejects.toThrow(/Reserved/);
  expect(project.rsi.review(draft.id, pairs)).toEqual(review);
  expect(() => project.rsi.propose({ ...request, change: skill })).toThrow(/reserved/);
  expect(project.rsi.publish(review.id, decision).kind).toBe('publish');
});

it('blocks reverse contamination before storage, including late source links and report specs', async () => {
  const { review } = reviewed();
  const { implementation: _unused, ...input } = observation(10);
  const test = syntheticHoldout();
  const id = await project.observe(input);
  await expect(project.observe({ ...input, sourceDigest: test.taskDigest })).rejects.toThrow(
    /Reserved/,
  );
  expect(await project.observe(input)).toBe(id);
  await expect(
    project.observe({ ...input, runId: 'copy', taskDigest: test.taskDigest }),
  ).rejects.toThrow(/Reserved/);
  await expect(
    project.observe({
      ...input,
      runId: 'copy',
      sourceDigest: digest('new source'),
      taskDigest: digest('new task'),
      evalSpecDigest: test.gate.evalSpecDigest,
    }),
  ).rejects.toThrow(/Reserved/);
  expect(project.rsi.publish(review.id, decision).kind).toBe('publish');
});

it('excludes source bytes seen through a composite task without exporting or re-keying the entry', async () => {
  const { implementation: _unused, ...input } = observation(10);
  const sourceDigest = syntheticHoldout().taskDigest;
  const id = await project.observe(input);
  expect(await project.observe({ ...input, sourceDigest })).toBe(id);
  expect(await project.observe(input)).toBe(id);
  expect(project.inspect(id).document).not.toHaveProperty('sourceDigest');
  expect(project.rsi.preview(request, request.holdouts)).toEqual({
    eligible: false,
    reason: 'overlap',
  });
  await expect(project.observe({ ...input, sourceDigest: digest('replacement') })).rejects.toThrow(
    /Conflicting/,
  );
  await expect(project.observe({ ...input, sourceDigest: 'invalid' })).rejects.toThrow(/Invalid/);
  expect(() => project.rsi.propose(request)).toThrow(/overlaps/);
  project.retract(id, 'no longer used');
  expect(() => project.rsi.propose(request)).toThrow(/overlaps/);
});

it('protects holdout specifications on untagged evaluations, even after withdrawal', async () => {
  const test = syntheticHoldout();
  const { implementation: _unused, ...input } = observation(10);
  const evalSpecDigest = test.gate.evalSpecDigest;
  const id = await project.observe({ ...input, evalSpecDigest });
  expect(id).toBe(digest({ ...input, project: 'rsi', kind: 'fact' }));
  expect(project.inspect(id).evalSpecDigest).toBe(evalSpecDigest);
  expect(await project.observe({ ...input, evalSpecDigest })).toBe(id);
  await expect(project.observe({ ...input, evalSpecDigest: digest('changed') })).rejects.toThrow(
    /Conflicting/,
  );
  expect(project.rsi.assess(scope, rule).eligible).toBe(true);
  expect(() => project.rsi.propose(request)).toThrow(/overlaps/);
  project.retract(id, 'no longer used');
  expect(() => project.rsi.propose(request)).toThrow(/overlaps/);
});

it('keeps legacy untagged receipts idempotent and their EvalSpecs out of holdouts', async () => {
  const { implementation, ...input } = observation(10);
  const { candidateDigest, generatorEnvelopeDigest } = implementation!;
  const evalSpecDigest = syntheticHoldout().gate.evalSpecDigest;
  const previous = {
    ...input,
    summary: `Candidate ${candidateDigest.slice(0, 12)} passed. time=7 (minimize).`,
    fact: `Candidate ${candidateDigest} passed. Measured time=7 (minimize). EvalSpec ${evalSpecDigest}, generator envelope ${generatorEnvelopeDigest}.`,
  };
  const id = await project.observe(previous);
  expect(() => project.rsi.propose(request)).toThrow(/overlaps/);
  const replay = { ...previous, evalSpecDigest };
  expect(await project.observe(replay)).toBe(id);
  expect(project.inspect(id).document.implementation).toBeUndefined();
  await expect(project.observe({ ...replay, evalSpecDigest: digest('different') })).rejects.toThrow(
    /Conflicting/,
  );
  await expect(project.observe({ ...replay, reportDigest: digest('different') })).rejects.toThrow(
    /Conflicting/,
  );
  project.retract(id, 'old');
  expect(() => project.rsi.propose(request)).toThrow(/overlaps/);
});

it('rejects missing, switched, reused or mutated holdout evaluations and mismatched memory', () => {
  const { rsi } = project;
  const draft = rsi.propose(request);
  const pairs = draft.tests.map(test => syntheticPair(test));
  const first = pairs[0]!;
  const second = pairs[1]!;
  const { proposed } = second;
  for (const invalid of [
    [first],
    [second, first],
    [first, first],
    ...[
      { sourceCheckpoint: 'different' },
      { experimentDigest: digest('other') },
      { variantDigest: second.baseline.variantDigest },
      { evaluation: { ...proposed.evaluation, hardPassed: false } },
      { report: first.baseline.report },
      { candidate: { ...proposed.candidate, memoryDigest: digest('swapped') } },
      { candidate: { ...proposed.candidate, attemptId: first.proposed.candidate.attemptId } },
    ].map(patch => [first, { ...second, proposed: { ...proposed, ...patch } }]),
  ])
    expect(() => rsi.review(draft.id, invalid)).toThrow();
  expect(rsi.history(target)).toHaveLength(1);
  expect(rsi.review(draft.id, pairs).verdict).toBe('requires_owner_review');
});

it('rejects unrelated changes and holdouts that overlap active or withdrawn examples', () => {
  const { rsi } = project;
  const test = syntheticHoldout();
  for (const holdouts of [
    [],
    [test, test],
    [{ ...test, gate: { ...test.gate, minImprovement: 0 } }],
    [{ ...test, gate: { ...test.gate, requireBaselineHardGatePass: false } }],
    [{ ...test, taskDigest: observation(0).taskDigest! }],
    [
      {
        ...test,
        gate: { ...test.gate, evalSpecDigest: observation(0).implementation!.evalSpecDigest },
      },
    ],
  ])
    expect(() => rsi.propose({ ...request, holdouts })).toThrow();
  for (const invalid of [
    { ...change, sandbox: 'off' },
    { ...skill, executable: '/bin/sh' },
    { ...change, text: '  ' },
    { ...change, text: '文'.repeat(24000) },
    { ...skill, id: '../other' },
    { ...skill, references: { 'references/../private': 'invalid' } },
    { ...skill, references: { 'scripts/actions': 'invalid' } },
    { ...skill, references: { 'references/sizing.md': 'too much'.repeat(10000) } },
  ])
    expect(() => rsi.propose({ ...request, change: invalid })).toThrow();
  expect(() => rsi.propose({ ...request, topics: ['sort'] })).toThrow(/scope/);
  expect(() => rsi.propose({ ...request, basis: { ...rule, strategy: 'other' } })).toThrow(
    /strategy/,
  );
  project.retract(ids[0]!, 'Invalid');
  project.retract(ids[1]!, 'Invalid');
  expect(() =>
    rsi.propose({
      ...request,
      basis: 'observations',
      holdouts: [{ ...test, taskDigest: observation(0).taskDigest! }],
    }),
  ).toThrow(/overlaps/);
});

it('rechecks corrections, negatives and competing publications under the same project lock', async () => {
  const { rsi } = project;
  const { review } = reviewed();
  const sibling = reviewed({ ...request, change: skill });
  const other = open();
  try {
    await other.observe({ ...observation(8), topics: ['sort'] });
    const release = other.rsi.publish(sibling.review.id, decision);
    expect(() => rsi.publish(review.id, decision)).toThrow(/Stale/);
    const next = reviewed();
    await other.correct(ids[0]!, {
      runId: 'correction',
      fact: 'Wrong label',
      summary: 'Withdrawn',
      reportDigest: digest('correction'),
    });
    expect(() => rsi.publish(next.review.id, decision)).toThrow(/changed/);
    expect(() => rsi.propose(request)).toThrow(/insufficient_coverage/);
    expect(rsi.resolve(target, release.id).texts).toEqual([skill.text]);
    await other.observe(observation(4, 12));
    expect(rsi.assess(scope, rule)).toEqual({
      eligible: false,
      reason: 'negative_or_missing_result',
    });
  } finally {
    other.close();
  }
});

it('counts rediscovered code once, includes negative repeats, and binds each holdout to the declared memory', async () => {
  const { rsi } = project;
  const repeat = (index: number, time: number): MemoryObservation => ({
    ...observation(index, time),
    taskDigest: observation(0).taskDigest!,
    implementation: {
      ...observation(index, time).implementation!,
      candidateDigest: observation(0).implementation!.candidateDigest,
      evalSpecDigest: observation(0).implementation!.evalSpecDigest,
    },
  });
  await project.observe(repeat(8, 8));
  const result = rsi.assess(scope, rule);
  expect(result.eligible && result.support).toHaveLength(4);
  expect(result.eligible && result.support[0]?.score).toBe(7.5);
  const { memoryDigest: _removed, ...missing } = syntheticHoldout();
  expect(() => rsi.propose({ ...request, holdouts: [missing] })).toThrow(/memory/);
  expect(rsi.assess(scope, { ...rule, minCandidatesPerTask: 3 }).eligible).toBe(false);
  const { review } = reviewed();
  await project.observe(repeat(9, 12));
  expect(rsi.assess(scope, rule)).toMatchObject({
    eligible: false,
    reason: 'negative_or_missing_result',
  });
  expect(() => rsi.publish(review.id, decision)).toThrow(/changed/);
});

it('freezes approved reference texts with SKILL.md in a deterministic order', () => {
  const { rsi } = project;
  const references = { 'references/width.md': 'Bytes', 'references/limits.md': 'Max' };
  const draft = rsi.propose({ ...request, change: { ...skill, references } });
  const reordered = Object.fromEntries(Object.entries(references).reverse());
  expect(rsi.propose({ ...request, change: { ...skill, references: reordered } })).toEqual(draft);
  const variant = rsi.variants(target, draft.id).proposed;
  expect(variant.texts).toEqual([
    `${skill.text}\n\n## references/limits.md\n\nMax\n\n## references/width.md\n\nBytes`,
  ]);
  references['references/limits.md'] = 'Different';
  expect(() => rsi.propose({ ...request, change: { ...skill, references } })).toThrow(/reserved/);
  const changed = rsi.propose({
    ...request,
    holdouts: [syntheticHoldout('changed')],
    change: { ...skill, references },
  });
  expect(changed.tests[0]?.plan.variants.proposed).not.toBe(draft.tests[0]?.plan.variants.proposed);
  expect(digest(variant.node)).toBe(draft.tests[0]?.plan.variants.proposed);
});

it('updates a single skill without moving it past its siblings', () => {
  const { rsi } = project;
  const publish = (id: string, text: string) => {
    const { review } = reviewed({ ...request, change: { kind: 'skill', id, text } });
    return rsi.resolve(target, rsi.publish(review.id, decision).id);
  };
  publish('first', 'first content');
  publish('second', 'second content');
  const latest = publish('first', 'new content');
  expect(latest.texts).toEqual(['new content', 'second content']);
  expect(latest.node.config.skills).toMatchObject([
    { id: 'first', version: 3 },
    { id: 'second', version: 2 },
  ]);
});

it('detects tampering without reading review results back into development', () => {
  const before = project.exportDevelopment(scope);
  const { review } = reviewed();
  const db = new DatabaseSync(join(directory, 'memory.sqlite'));
  try {
    db.prepare("UPDATE rsi_events SET body=json_set(body,'$.verdict','reject') WHERE id=?").run(
      review.id,
    );
    expect(() => project.rsi.inspect(review.id)).toThrow(/integrity/);
    expect(() => project.rsi.timeline(target)).toThrow(/integrity/);
    expect(() => project.rsi.publish(review.id, decision)).toThrow(/integrity/);
    expect(project.exportDevelopment(scope)).toEqual(before);
  } finally {
    db.close();
  }
});
