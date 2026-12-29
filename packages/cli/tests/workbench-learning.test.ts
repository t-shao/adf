import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { MemoryHost, type MemoryProvider } from '@adf/runtime/host';
import { expect, it, vi } from 'vitest';
import { syntheticHoldout, syntheticPair } from '../../runtime/tests/fixtures/rsi.js';
import { indexReports } from '../src/analysis/catalog.js';
import type { ValidationPlan } from '../src/improvement/validation.js';
import { Workbench } from '../src/web/workbench.js';
import { Workspace } from '../src/workspace.js';
import { fixture, topics } from './memory-fixture.js';
import { sampleScope, workflows } from './sample-workflows.js';

it('links feedback only to unique reports, retaining a zero score and ignoring guesses', () => {
  const first = {
    round: 1,
    report: 'one',
    candidate: 'candidate',
    verdict: 'passed',
    selected: true,
    metrics: { value: 0 },
  } as const;
  const second = { ...first, round: 2, report: 'two', verdict: 'failed' } as const;
  const links = indexReports([first, second, { ...second, round: 3 }], 'value');
  expect(links.get('one')).toEqual({ round: 1, score: 0, passed: true });
  expect(links.get('two')).toBeUndefined();
  const strategy = { source: 'agent', text: 'Try splitting the loop' } as const;
  expect(indexReports([{ ...first, strategy }]).get('one')?.strategy).toEqual(strategy);
  expect(links.get('missing')).toBeUndefined();
  expect(indexReports([second]).get('two')).toEqual({ round: 2, passed: false });
});

it('resolves identical reports by verifier and links outcome-only repairs without publishing a file', () => {
  const first = {
    round: 1,
    report: 'same',
    candidate: 'same-code',
    verdict: 'passed',
    selected: true,
  } as const;
  const second = { ...first, round: 2, selected: false };
  const source = { producerAttemptId: 'generate', attemptId: 'first', reportDigest: 'same' };
  const index = indexReports(
    [first, second],
    undefined,
    new Map([
      [1, source],
      [2, { ...source, attemptId: 'second' }],
    ]),
    true,
  );
  expect(index.get('same')).toBeUndefined();
  expect(index.get('same', 'first')).toEqual({ round: 1, passed: true, delivered: true });
  expect(index.get('same', 'second')).toEqual({ round: 2, passed: true });
  const repair = indexReports([
    { round: 1, candidate: 'repair', selected: false, verdict: 'failed', source },
  ]);
  expect(repair.get('same', 'wrong')).toBeUndefined();
  expect(repair.get('same', 'first')).toEqual({ round: 1, passed: false });
  expect(repair.get('other', 'first')).toBeUndefined();
});

// Submitting these runs preflights the real Agent sandbox even before Codex approval.
it('[os-agent] limits corrections to a registered role and shows the frozen context separately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-context-'));
  const { config, policy, options } = fixture(root);
  const project = MemoryHost.open(policy.memory);
  try {
    const registry = join(root, 'registry.json');
    writeFileSync(
      registry,
      JSON.stringify({ repair: { config, policy: options.policyPath, runners: options.runners } }),
    );
    const workspace = new Workspace(join(root, 'state'), registry, true, workflows);
    const app = new Workbench(workspace, {
      run: false,
      resume: false,
      decide: false,
      cancel: false,
      memory: true,
      feedback: true,
    });
    const id = await project.observe({
      role: 'diagnose',
      workflow: 'bug-triage',
      ...sampleScope(config, options),
      topics,
      partition: 'development',
      reportDigest: digest('result'),
      runId: 'prior',
      summary: 'Old finding',
      fact: 'Development record',
    });
    const start = await workspace.write(writer => writer.submit('repair', 'first'));
    const data = await app.dashboard();
    const run = data.runs[0]!.id;
    expect(start.status.memory?.runId).toBeTruthy();
    expect(JSON.stringify(data)).not.toContain('Old finding');
    const view = await app.learning({ run });
    if (!('scope' in view)) throw new Error('Missing learning page');
    expect(view.history?.entries).toMatchObject([
      { text: 'Development record', excerpt: 'Old finding', reads: 0 },
    ]);
    expect(view.history?.entries[0]?.context).toBeUndefined();
    expect(view.history?.readsByRole).toEqual({ diagnose: 0, fix: 0 });
    expect(view.records).toEqual([]);
    expect(JSON.stringify(view)).not.toContain(root);
    expect(JSON.stringify(view)).not.toContain('prior');
    const scope = view.scope.id;
    const correction = { scope, id, action: 'correct', text: 'Check the token boundary.' };
    await expect(
      app.feedback({ ...correction, scope: view.options.find(item => item.role === 'fix')!.id }),
    ).rejects.toThrow();
    await expect(app.feedback({ ...correction, strategies: ['unauthorized'] })).rejects.toThrow();
    await app.feedback(correction);
    await app.feedback(correction);
    expect(await app.learning({ run })).toEqual(view);
    const current = await app.learning({ scope });
    if (!('scope' in current)) throw new Error('Missing corrected record');
    expect(current.records).toMatchObject([
      { fact: correction.text, kind: 'correction', previous: 'Old finding' },
    ]);
    const updated = await workspace.write(writer => writer.submit('repair', 'next'));
    expect(JSON.stringify(updated.status.approval)).toContain('Check the token boundary.');
    const retract = {
      scope,
      id: current.records[0]!.id,
      action: 'retract',
      text: 'Wrong assumption.',
    };
    await app.feedback(retract);
    expect(await app.learning({ scope })).toMatchObject({ records: [] });
    writeFileSync(registry, '{}');
    await expect(app.feedback(retract)).rejects.toThrow();
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('[os-agent] surfaces recent inferences only while their exact sources are active, without querying a provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-insights-'));
  const { config, policy, options } = fixture(root);
  const memory = { ...policy.memory, allowExport: true };
  writeFileSync(options.policyPath, JSON.stringify({ ...policy, memory }));
  const registry = join(root, 'registry.json');
  writeFileSync(
    registry,
    JSON.stringify({ repair: { config, policy: options.policyPath, runners: options.runners } }),
  );
  const provider = {
    id: 'synthetic-non-os',
    retain: vi.fn(async () => {}),
    recall: vi.fn<MemoryProvider['recall']>(),
  };
  const open = MemoryHost.open;
  const project = open(memory, provider);
  const binding = vi
    .spyOn(MemoryHost, 'open')
    .mockImplementation((owner, _, observer) => open(owner, provider, observer));
  try {
    const prior = (fact: string) =>
      project.observe({
        role: 'diagnose',
        workflow: 'bug-triage',
        ...sampleScope(config, options),
        partition: 'development',
        topics,
        runId: 'private-run',
        reportDigest: digest(fact),
        summary: fact,
        fact,
      });
    const first = await prior('A boundary failure');
    const second = await prior('A second occurrence');
    provider.recall.mockResolvedValue([
      { sources: [first], text: 'Consider the end of input.', uncertainty: 'high' },
      { sources: [first, second], text: 'Check token boundaries.', uncertainty: 'unknown' },
    ]);
    const workspace = new Workspace(join(root, 'state'), registry, true, workflows);
    await workspace.write(writer => writer.submit('repair', 'first'));
    await workspace.write(writer => writer.submit('repair', 'next'));
    expect(provider.recall).toHaveBeenCalled();
    provider.recall.mockClear();
    binding.mockClear();

    const app = new Workbench(workspace, {
      run: false,
      resume: false,
      decide: false,
      cancel: false,
      memory: true,
    });
    const data = await app.dashboard();
    const run = data.runs[0]!.id;
    const page = await app.learning({});
    if (!('scope' in page) || !page.recent) throw new Error('Missing insights');
    const { uses, insights } = page.recent;
    expect(page.total).toBe(2);
    expect(page.records[0]).toMatchObject({ state: 'completed', pending: false });
    expect(insights).toHaveLength(2);
    expect(insights.map(item => item.uncertainty).sort()).toEqual(['high', 'unknown']);
    for (const item of insights) {
      expect(item.appearances).toHaveLength(2);
      expect(item.appearances[0]).toMatchObject({
        run,
        reads: 0,
        entry: expect.stringMatching(/^M\d+$/),
      });
    }
    const combined = insights.find(item => item.sources.length === 2)!;
    expect(combined.sources.map(source => source.recordId).sort()).toEqual([first, second].sort());
    expect(uses[first]).toHaveLength(2);
    expect(uses[second]).toHaveLength(2);
    expect(JSON.stringify(page)).not.toMatch(/private-run|synthetic-non-os/);
    expect(JSON.stringify(data)).not.toContain('Check token boundaries');
    const before = await app.learning({ run });
    expect(JSON.stringify(before)).not.toContain('"recordId"');
    expect(
      await app.learning({ scope: page.options.find(item => item.role === 'fix')!.id }),
    ).toMatchObject({ recent: { insights: [], uses: {} }, records: [] });
    project.retract(first, 'Incorrect reference');
    expect(await app.learning({})).toMatchObject({ recent: { insights: [] }, total: 1 });
    expect(await app.learning({ run })).toEqual(before);
    expect(provider.recall).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
  } finally {
    binding.mockRestore();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function validationFixture(root: string) {
  const { config, policy, options } = fixture(root);
  const project = MemoryHost.open(policy.memory);
  try {
    const registry = join(root, 'registry.json');
    writeFileSync(
      registry,
      JSON.stringify({ repair: { config, policy: options.policyPath, runners: options.runners } }),
    );
    const workspace = new Workspace(join(root, 'state'), registry, true, workflows);
    const record = {
      role: 'diagnose',
      workflow: 'bug-triage',
      ...sampleScope(config, options),
      topics,
      partition: 'development' as const,
      reportDigest: digest('result'),
      runId: 'prior',
      taskDigest: digest('development'),
      summary: 'Missing bounds',
      fact: 'Check token bounds',
    };
    const source = await project.observe(record);
    const grants = {
      run: false,
      resume: false,
      decide: false,
      cancel: false,
      memory: true,
      rsi: true,
    };
    return { workspace, grants, project, record, source };
  } catch (error) {
    project.close();
    throw error;
  }
}

it.each([true, false])(
  'locks competing registered plans across workbench restarts (reversed: %s)',
  async reverse => {
    const root = mkdtempSync(join(tmpdir(), 'adf-mixed-'));
    const { workspace, grants, project, record, source } = await validationFixture(root);
    try {
      const dispatched: string[] = [];
      const sample = (family: string, taskDigest: string) => ({
        family,
        taskDigest,
        sourceDigest: taskDigest,
      });
      let receipt: ReturnType<typeof syntheticPair> | undefined;
      const recover = vi.fn(async () => receipt);
      function plan(name: string, alternate: boolean): ValidationPlan {
        const holdout = syntheticHoldout(name);
        return {
          profile: 'repair',
          role: 'diagnose',
          revision: digest(name),
          cases: [holdout],
          basis: 'observations',
          summary: 'Check bounds',
          change: { kind: 'prompt', text: 'Check token bounds.' },

          hypothesis: {
            mechanism: alternate ? 'Inspect the boundary' : 'Check bounds',
            prediction: 'Reduce cost',
            guard: 'Retain quality',
            evidence: [source],
            asset: { kind: 'prompt', id: 'diagnose-prompt' },
          },
          split: {
            development: [sample('dev', record.taskDigest)],
            selection: [],
            final: [sample('final', holdout.taskDigest)],
          },
          async prepare({ target }) {
            return {
              trials: [
                {
                  holdout,
                  recover,
                  async run(reader, id) {
                    dispatched.push(name);
                    const frozen = reader.variants(target, id).tests[0]!;
                    if (name === 'second') return syntheticPair(frozen);
                    receipt = syntheticPair(frozen, 12);
                    throw new Error('Lost confirmation');
                  },
                },
              ],
            };
          },
        };
      }
      const app = (plan: ValidationPlan) =>
        new Workbench(workspace, { ...grants, validate: true, publish: true }, undefined, [plan]);
      async function page(host: Workbench) {
        const view = await host.learning({});
        if (!('scope' in view) || !view.releases) throw new Error('Missing releases');
        return { scope: view.scope.id, ...view.releases };
      }
      async function request(host: Workbench) {
        const { scope, candidates } = await page(host);
        const row = candidates[0]!;
        if (!('id' in row)) throw new Error(row.reason);
        return { scope, id: row.id };
      }
      const first = plan('first', reverse);
      const one = app(first);
      const original = await request(one);
      await expect(one.validate(original)).rejects.toThrow(/Lost confirmation/);
      const two = app(plan('second', !reverse));
      const alternate = await request(two);
      await expect(two.validate(alternate)).rejects.toThrow(/already reserved/);
      await app(first).validate(original);
      await expect(two.validate(alternate)).rejects.toThrow(/Repeated rejected/);
      const view = await page(two);
      expect(view.proposals).toMatchObject([{ review: { accepted: false } }]);
      expect(() =>
        two.decide({
          scope: view.scope,
          id: view.proposals[0]!.review!.id,
          action: 'publish',
          reason: 'Check rejection',
        }),
      ).toThrow();
      expect((await page(two)).versions).toEqual([]);
      expect(dispatched).toEqual(['first']);
      expect(recover).toHaveBeenCalledTimes(1);
    } finally {
      project.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('holds an exact workbench plan across an interrupted validation and separates explicit release authority', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-validation-'));
  const { workspace, grants, project, record, source } = await validationFixture(root);
  try {
    let calls = 0;
    let closed = 0;
    let committed: ReturnType<typeof syntheticPair> | undefined;
    const final = (taskDigest: string) => [
      { family: 'final', taskDigest, sourceDigest: taskDigest },
    ];
    const split = {
      development: [
        { family: 'development', taskDigest: record.taskDigest, sourceDigest: record.taskDigest },
      ],
      selection: [],
      final: final(syntheticHoldout().taskDigest),
    };
    const plan: ValidationPlan = {
      split,
      hypothesis: {
        mechanism: 'Check bounds',
        prediction: 'Correct the token',
        guard: 'Preserve valid inputs',
        evidence: [source],
        asset: { kind: 'prompt', id: 'diagnose-prompt' },
      },
      profile: 'repair',
      role: 'diagnose',
      revision: digest('fixture'),
      cases: [
        {
          taskDigest: syntheticHoldout().taskDigest,
          gate: { evalSpecDigest: syntheticHoldout().gate.evalSpecDigest },
        },
      ],
      basis: 'observations',
      summary: 'Check bounds',
      change: { kind: 'prompt', text: 'Look for token bounds.' },
      rule: {
        id: 'fixed',
        revision: digest('rule'),
        allowFailedBaseline: true,
        evaluate: () => ({ decision: 'accept', reason: 'fixed' }),
      },
      async prepare({ rule, target }) {
        const test = syntheticHoldout();
        const holdout = { ...test, gate: { ...rule!, evalSpecDigest: test.gate.evalSpecDigest } };
        return {
          close() {
            closed++;
          },
          trials: [
            {
              holdout,
              async run(reader, id) {
                calls++;
                const frozen = reader.variants(target, id);
                committed = syntheticPair(frozen.tests[0]!, 0, true, 0, {
                  baselineFailure: 'correctness_failed',
                });
                if (calls === 1) throw new Error('Simulated interruption');
                return committed;
              },
              async recover() {
                return committed;
              },
            },
          ],
        };
      },
    };
    const host = new Workbench(workspace, { ...grants, validate: true }, undefined, [plan]);
    const page = async (app = host) => {
      const view = await app.learning({});
      if (!('scope' in view) || !view.releases) throw new Error('Missing improvement page');
      return {
        scope: view.scope.id,
        fix: view.options.find(option => option.role === 'fix')!.id,
        ...view.releases,
      };
    };
    const seen = new Workbench(workspace, { ...grants, validate: true }, undefined, [
      {
        ...plan,
        cases: [{ taskDigest: record.taskDigest, gate: plan.cases[0]!.gate }],
      },
    ]);
    expect((await page(seen)).candidates).toMatchObject([{ reason: 'overlap' }]);
    expect(closed).toBe(0);
    const initial = await page();
    const candidate = initial.candidates[0]!;
    if (!('id' in candidate)) throw new Error('Expected validation proposal');
    const request = { scope: initial.scope, id: candidate.id };
    expect(await host.change(request)).toMatchObject({
      before: 'Diagnose the problem.',
      after: plan.change.text,
      evidence: [{ summary: record.summary }],
    });
    expect(calls).toBe(0);
    await expect(host.validate({ ...request, decision: 'accept' })).rejects.toThrow();
    for (const cases of [
      [...plan.cases, ...plan.cases],
      [{ ...plan.cases[0]!, taskDigest: digest('substituted') }],
    ]) {
      const mismatch = new Workbench(workspace, { ...grants, validate: true }, undefined, [
        {
          ...plan,
          cases,
          split: { ...split, final: cases.flatMap(item => final(item.taskDigest)) },
        },
      ]);
      const invalid = (await page(mismatch)).candidates[0]!;
      if (cases.length > 1) {
        expect(invalid).toMatchObject({ reason: 'unavailable' });
        continue;
      }
      if (!('id' in invalid)) throw new Error('Expected candidate');
      await expect(mismatch.validate({ ...request, id: invalid.id })).rejects.toThrow();
    }
    expect(calls).toBe(0);
    expect(closed).toBe(1);
    closed = 0;
    const mixed = new Workbench(workspace, { ...grants, validate: true }, undefined, [
      { ...plan, revision: 'invalid' },
      plan,
    ]);
    expect((await page(mixed)).candidates).toMatchObject([{ reason: 'unavailable' }, candidate]);
    await expect(mixed.validate(request)).rejects.toThrow(/interruption/);
    expect(closed).toBe(1);
    expect((await page()).candidates).toMatchObject([{ resume: true }]);
    const first = host.validate(request);
    await expect(host.validate(request)).rejects.toThrow();
    await first;
    await host.validate(request);
    expect(calls).toBe(1);
    expect(closed).toBe(2);
    const reviewed = await page();
    expect(reviewed.versions).toEqual([]);
    expect(reviewed.candidates).toEqual([]);
    expect(reviewed.proposals).toMatchObject([
      { review: { accepted: true, passed: 1, joint: true }, stale: false },
    ]);
    expect(JSON.stringify(reviewed)).not.toContain('synthetic-non-os');
    const proposal = reviewed.proposals[0]!;
    const details = await host.change({ id: proposal.id, scope: initial.scope });
    expect(details.impact).toEqual({ baselinePassed: 0, proposedPassed: 1 });
    expect(details.gates).toEqual([{ rule: 'fixed' }]);
    expect(JSON.stringify(details)).not.toContain(syntheticHoldout().taskDigest);
    await expect(host.change({ id: proposal.id, scope: initial.fix })).rejects.toThrow();
    const approval = {
      scope: initial.scope,
      id: proposal.review!.id,
      action: 'publish',
      reason: 'Checked the controlled comparison',
    };
    expect(() => host.decide(approval)).toThrow();
    const publisher = new Workbench(workspace, { ...grants, publish: true }, undefined, [plan]);
    expect(() => publisher.decide({ ...approval, scope: initial.fix })).toThrow();
    expect(() => publisher.decide({ ...approval, owner: 'spoofed' })).toThrow();
    expect(() => publisher.decide({ ...approval, reason: '' })).toThrow();
    expect(() => new Workbench(workspace, { ...grants, publish: true }).decide(approval)).toThrow(
      /trusted/,
    );
    publisher.decide(approval);
    publisher.decide(approval);
    const released = await page();
    expect(released.versions).toHaveLength(1);
    expect(released.candidates).toEqual([]);
    const release = released.versions[0]!.id;
    const revoke = { ...approval, id: release, action: 'revoke' };
    expect(() => publisher.decide(revoke)).toThrow(/exact/);
    publisher.decide({ ...revoke, blockStable: release });
    expect((await page()).versions[0]?.revoked).toBeTruthy();
    publisher.decide({ ...revoke, action: 'rollback' });
    expect((await page()).versions[0]?.proposal).toBeNull();
    expect((await page()).candidates).toMatchObject([{ reason: 'consumed' }]);
    const fresh = syntheticHoldout('next');
    const next: ValidationPlan = {
      ...plan,
      revision: digest('next'),
      change: { kind: 'prompt', text: 'Check token bounds at both ends.' },
      split: { ...split, final: final(fresh.taskDigest) },
      cases: [
        { taskDigest: fresh.taskDigest, gate: { evalSpecDigest: fresh.gate.evalSpecDigest } },
      ],
      async prepare(context) {
        const prepared = await plan.prepare(context);
        const holdout = {
          ...fresh,
          gate: { ...context.rule!, evalSpecDigest: fresh.gate.evalSpecDigest },
        };
        return { ...prepared, trials: [{ ...prepared.trials[0]!, holdout }] };
      },
    };
    const updated = new Workbench(workspace, { ...grants, validate: true }, undefined, [next]);
    const current = (await page(updated)).candidates[0]!;
    if (!('id' in current)) throw new Error('Missing renewed plan');
    await updated.validate({ scope: initial.scope, id: current.id });
    const latest = (await page()).proposals[0]!;
    project.retract(source, 'No longer supported');
    expect((await page()).proposals[0]?.stale).toBe(true);
    expect(() => publisher.decide({ ...approval, id: latest.review!.id })).toThrow(/changed/);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});
