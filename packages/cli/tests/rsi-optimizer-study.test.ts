import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { checkSplit, MemoryHost, withMemory } from '@adf/runtime/host';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { summarizeExp2 } from '../../../benchmarks/rsi-optimizer-study/exp2.mjs';
import {
  classifyEditBudget,
  contiguousEditBytes,
  hunkEditStats,
  summarizeEditTelemetry,
} from '../../../benchmarks/rsi-optimizer-study/metrics.mjs';
import {
  runRsiOptimizerStudy,
  type StudyHost,
  type Trial,
} from '../../../benchmarks/rsi-optimizer-study/runner.mjs';
import {
  buildStudySplit,
  StudyLedger,
  sample,
} from '../../../benchmarks/rsi-optimizer-study/study.mjs';
import { syntheticHoldout, syntheticPair } from '../../runtime/tests/fixtures/rsi.js';

const python = process.env.ADF_GEPA_PYTHON;
const topics = ['compiler'];
const baselinePrompt = 'Optimize the kernel.';
const candidate = 'Optimize the kernel. Preserve integer bounds.';
const owner = { owner: 'fixture', reason: 'Checked both frozen comparisons.' };
const marker = 'FINAL-PRIVATE-7';
const splitOptions = { devPareto: ['histogram-32', 'matmul-128'] };
const target = {
  workflow: 'native-compiler',
  role: 'optimize',
  contractDigest: digest('native-compiler-v1'),
  node: withMemory(
    {
      kind: 'exec',
      runner: { id: 'codex', version: 1 },
      inputs: {},
      outputs: {},
      outcomes: ['ok'],
      config: {
        sandbox: 'workspace-write',
        promptRef: {
          kind: 'prompt',
          id: 'compiler',
          version: 1,
          digest: createHash('sha256').update(baselinePrompt).digest('hex'),
        },
      },
    } satisfies ExecStepNode,
    { topics },
  ),
};

let directory: string;
const openProject = () => MemoryHost.open({ project: 'study', directory, topics });
const openLedger = () => new StudyLedger(join(directory, 'ledger'), { dev: 24, reflect: 2 });
let project: ReturnType<typeof openProject>;
let ledger: StudyLedger;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'adf-optimizer-study-'));
  project = openProject();
  ledger = openLedger();
});

afterEach(() => {
  project.close();
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(arm: StudyHost['arm']): StudyHost {
  const { split } = buildStudySplit(splitOptions);
  return {
    arm,
    project,
    ledger,
    target,
    topics,
    baselinePrompt,
    splitOptions,
    holdouts: split.final.map(({ taskDigest }, index) => ({
      ...syntheticHoldout(`${marker}-${index}`),
      taskDigest,
    })),
    claim: {
      summary: 'Preserve bounds during optimization',
      mechanism: 'Explicit bounds prevent unsafe integer rewrites.',
      prediction: 'Cost falls by at least one unit on both frozen cases.',
      guard: 'Quality remains at least 98 and hard gates pass.',
    },
    evaluate: vi.fn(async (prompt: string, taskId: string) => ({
      score: prompt === baselinePrompt ? 0.25 : 0.75,
      hardPassed: true,
      failureStage: 'quality',
      counterexample: 'width=1',
      diagnostics: `Check bounds for ${taskId}`,
      atifSummary: 'synthetic-non-os trajectory',
      generatedSummary: 'synthetic-non-os kernel',
      privateLog: marker,
    })),
    reflect: vi.fn(async () => candidate),
    run: vi.fn(async ({ test }: Trial) => syntheticPair(test)),
  };
}

function assertPrivate(value: unknown) {
  const encoded = JSON.stringify(value);
  expect(encoded).not.toContain(marker);
  expect(encoded).not.toContain('boxfilter');
  for (const task of buildStudySplit().split.final) {
    expect(encoded).not.toContain(task.taskDigest);
    expect(encoded).not.toContain(task.sourceDigest);
  }
}

it('counts UTF-8 bytes and classifies distant edits independently of strict admission', () => {
  const middle = 'x'.repeat(10218);
  const before = `0123456789\n${middle}\n0123456789`;
  const after = `abcdefghij\n${middle}\nabcdefghij`;
  expect(Buffer.byteLength(before)).toBe(10240);
  const distant = classifyEditBudget(before, after);
  expect(distant).toMatchObject({
    contiguousEditBytes: 20480,
    hunkEditBytes: 42,
    hunkCount: 2,
    strictAllowed: false,
    hunkAllowed: true,
    falsePositive: true,
  });
  expect(contiguousEditBytes('中', '丯')).toBe(2);
  expect(hunkEditStats('中\nkeep\n', '📌\nkeep\n')).toEqual({
    removedBytes: 4,
    insertedBytes: 5,
    hunkCount: 1,
    hunkEditBytes: 9,
    beforeBytes: 9,
    afterBytes: 10,
  });
  const rewrite = classifyEditBudget(before, 'z'.repeat(10240));
  expect(rewrite.falsePositive).toBe(false);
  const small = classifyEditBudget('a', 'b');
  expect(summarizeEditTelemetry([distant, rewrite, small, small, small])).toEqual({
    total: 5,
    strictAllowed: 3,
    hunkAllowed: 4,
    falsePositives: 1,
    falsePositiveRate: 0.2,
    recommendation: '升级多区段 diff',
  });
  expect(summarizeEditTelemetry([distant, ...Array(9).fill(small)]).recommendation).toBe(
    '继续采样',
  );
  expect(summarizeEditTelemetry([small]).recommendation).toBe('保持现状');
});

it('matches all ten native source digests and uses source identities for live holdouts', () => {
  const final = ['boxfilter-5', 'boxfilter-7', 'conv1d-5', 'conv1d-9'];
  const { development, split } = buildStudySplit({
    ...splitOptions,
    final,
    useSourceDigestAsTaskDigest: true,
  });
  const tasks = [...development, ...final.map(sample)];
  expect(development.map(task => task.taskId)).toEqual([
    'histogram-64',
    'histogram-128',
    'matmul-64',
    'matmul-96',
    'histogram-32',
    'matmul-128',
  ]);
  expect(split.final.map(task => task.family)).toEqual([
    'boxfilter',
    'boxfilter',
    'conv1d',
    'conv1d',
  ]);
  checkSplit(
    split,
    development.map(task => task.taskDigest),
    split.final,
  );
  expect(sample('conv1d-5')).toMatchObject({ size: 5, rows: 1024, width: 4096, repeats: 16 });
  expect(sample('conv1d-9')).toMatchObject({ size: 9, rows: 1024, width: 4096, repeats: 12 });
  expect(new Set(tasks.map(task => task.taskId)).size).toBe(10);
  for (const { source, sourceDigest } of tasks) {
    expect(createHash('sha256').update(source).digest('hex')).toBe(sourceDigest);
  }
  expect(split.final.map(task => task.taskDigest)).toEqual(
    tasks.slice(-4).map(task => task.sourceDigest),
  );
});

it('allocates both GEPA cohorts exclusively to development and rejects cross-partition aliases', () => {
  const { split, development, devFeedback, devPareto } = buildStudySplit(splitOptions);
  expect(buildStudySplit().devPareto).toEqual([]);
  expect(split.selection).toEqual([]);
  expect(development.map(task => task.taskId)).toEqual([...devFeedback, ...devPareto]);
  expect(split.development.map(task => task.taskDigest)).toEqual(
    development.map(task => task.taskDigest),
  );
  expect(split.final.map(task => task.family)).toEqual(['boxfilter', 'boxfilter']);
  const first = split.development[0]!;
  for (const field of ['family', 'sourceDigest', 'taskDigest'] as const) {
    const final = [{ ...split.final[0]!, [field]: first[field] }];
    expect(() => checkSplit({ ...split, final }, [])).toThrow();
  }
  expect(() => buildStudySplit({ devPareto: ['boxfilter-5'] })).toThrow();
  expect(() => buildStudySplit({ selection: ['matmul-128'] })).toThrow();
});

it('durably charges failed attempts and reuses only the same prompt and task', async () => {
  expect(openLedger).toThrow();
  const tasks = buildStudySplit().split.development;
  const first = tasks[0]!.taskDigest;
  const second = tasks[1]!.taskDigest;
  const fail = async () => {
    throw new Error('interrupted');
  };
  await expect(ledger.evaluate(candidate, first, fail)).rejects.toThrow('interrupted');
  await expect(ledger.reflect(fail)).rejects.toThrow('interrupted');
  ledger.close();
  ledger = openLedger();
  expect(ledger.spent()).toEqual({ dev: 1, reflect: 1 });
  const concurrent = await Promise.all([
    ledger.evaluate(candidate, first, async () => 1),
    ledger.evaluate(candidate, first, fail),
  ]);
  expect(concurrent).toEqual([1, 1]);
  await ledger.evaluate(candidate, second, async () => 2);
  await ledger.reflect(async () => candidate);
  await expect(ledger.reflect(fail)).rejects.toThrow(/budget/);
  for (let index = 0; index < 21; index++) {
    await ledger.evaluate(candidate, digest(index), async () => index);
  }
  await expect(ledger.evaluate(baselinePrompt, first, fail)).rejects.toThrow(/budget/);
  expect(await ledger.evaluate(candidate, first, fail)).toBe(1);
  expect(await ledger.evaluate(candidate, second, fail)).toBe(2);
  expect(ledger.spent()).toEqual({ dev: 24, reflect: 2 });
});

it('B0 only measures the baseline', async () => {
  const host = fixture('B0');
  const report = await runRsiOptimizerStudy(host);
  expect(report.verdict).toBe('no_candidate');
  expect(report.budgetSpent).toEqual({ dev: 6, reflect: 0 });
  expect(host.run).not.toHaveBeenCalled();
  expect(project.rsi.timeline(target)).toEqual([]);
});

it.each(['B1', 'B2', 'B3'] as const)(
  '%s leaves publication to the owner and rolls back exactly',
  async arm => {
    const host = fixture(arm);
    if (arm === 'B2') {
      host.reflect = vi.fn(async () => 'Later candidate').mockResolvedValueOnce(candidate);
    }
    if (arm === 'B3') {
      host.searchDriver = async (config, callbacks) => {
        assertPrivate(config);
        await expect(callbacks.evaluate(candidate, 'boxfilter-5')).rejects.toThrow(/development/);
        const feedback = await Promise.all(
          config.devFeedback.map(task => callbacks.evaluate(baselinePrompt, task)),
        );
        assertPrivate(feedback);
        callbacks.proposal(await callbacks.reflect(feedback));
      };
    }
    const report = await runRsiOptimizerStudy(host);
    if (report.verdict !== 'requires_owner_review') throw new Error(report.verdict);
    expect(report.sequence).toBe(1);
    expect(report.mean).toBe(0.75);
    expect(report.budgetSpent.reflect).toBe(arm === 'B2' ? 2 : 1);
    expect(report.editTelemetry.total).toBe(arm === 'B2' ? 2 : 1);
    expect(host.run).toHaveBeenCalledTimes(2);
    expect(await runRsiOptimizerStudy(host)).toEqual(report);
    expect(host.run).toHaveBeenCalledTimes(2);
    assertPrivate(vi.mocked(host.reflect!).mock.calls);
    const { rsi } = project;
    const draft = rsi.inspect(report.proposalId);
    if (draft.kind !== 'proposal') throw new Error('Missing proposal');
    expect(draft.hypothesis?.evidence).toHaveLength(6);
    expect(draft.hypothesis?.evidence.every(id => draft.documentIds.includes(id))).toBe(true);
    expect(draft.editBytes).toBe(contiguousEditBytes(baselinePrompt, candidate));
    expect(draft.split).toEqual(buildStudySplit(splitOptions).split);
    expect(rsi.variants(target, draft.id).proposed.texts).toEqual([candidate]);
    expect(() => rsi.select(target, 'stable')).toThrow(/inactive/);
    const release = rsi.publish(report.reviewId, owner);
    expect(rsi.select(target, 'stable').texts).toEqual([candidate]);
    rsi.rollback(release.id, owner);
    expect(rsi.select(target, 'stable')).toMatchObject({ node: target.node, texts: [] });
  },
);

it('completes the baseline and GEPA winner before earlier proposals on a tight budget', async () => {
  const host = fixture('B3');
  const early = 'Early proposal';
  const evaluate = host.evaluate;
  host.evaluate = vi.fn(async (prompt, task, slot) => {
    const result = await evaluate(prompt, task, slot);
    return prompt === early ? { ...result, score: 0.3 } : result;
  });
  host.searchDriver = async (config, callbacks) => {
    const tasks = [...config.devFeedback, ...config.devPareto];
    for (const prompt of [early, candidate, baselinePrompt, 'another proposal']) {
      for (const task of tasks.slice(0, 5)) await callbacks.evaluate(prompt, task);
    }
    for (const task of tasks.slice(0, 2)) await callbacks.evaluate('partial', task);
    return { gepaBest: { prompt: candidate } };
  };
  const report = await runRsiOptimizerStudy(host);
  expect(report).toMatchObject({ sequence: 2, budgetSpent: { dev: 24 } });
  expect(
    vi
      .mocked(host.evaluate)
      .mock.calls.slice(-2)
      .map(([prompt, task]) => [prompt, task]),
  ).toEqual([
    [baselinePrompt, 'matmul-128'],
    [candidate, 'matmul-128'],
  ]);
});

it('summarizes paired speedups separately from each side’s pass rate', () => {
  const passed = (speedup: number) => ({ hardGatePassed: true, speedup });
  const failed = { hardGatePassed: false, speedup: null };
  const report = {
    arm: 'B3' as const,
    status: 'reviewed',
    verdict: 'reject',
    sequence: 1,
    budgetSpent: { dev: 24, reflect: 4 },
    elapsedMs: 1234,
    editTelemetry: { entries: [], ...summarizeEditTelemetry([]) },
    developmentResults: [
      { sequence: 0, scores: { a: 2, b: 0 }, hardPassed: { a: true, b: false } },
      { sequence: 1, scores: { a: 2, b: 3 }, hardPassed: { a: true, b: true } },
    ],
    finalRuns: 4,
    finalResults: [
      { taskId: 'boxfilter-5', baseline: passed(2), proposed: passed(4) },
      { taskId: 'boxfilter-7', baseline: passed(4), proposed: passed(1) },
      { taskId: 'conv1d-5', baseline: failed, proposed: passed(6) },
      { taskId: 'conv1d-9', baseline: passed(3), proposed: failed },
    ],
  };
  const [summary, empty] = summarizeExp2([
    report,
    {
      ...report,
      arm: 'B0',
      status: 'no_candidate',
      verdict: 'no_candidate',
      developmentResults: report.developmentResults.slice(0, 1),
      finalRuns: 0,
      finalResults: [],
    },
  ]).arms;
  expect(summary?.development.baseline).toMatchObject({ passRate: 0.5, mean: 1 });
  expect(summary?.development.selected).toMatchObject({ passRate: 1, mean: 2.5 });
  expect(summary?.final).toMatchObject({
    baselinePassed: 3,
    proposedPassed: 3,
    total: 4,
    paired: 2,
    baselinePassRate: 0.75,
    proposedPassRate: 0.75,
    worstTaskDelta: -0.75,
  });
  expect(summary?.final.geomMeanRatio).toBeCloseTo(Math.sqrt(0.5));
  expect(summary?.final.tasks.map(task => task.ratio)).toEqual([2, 0.25, null, null]);
  expect(empty?.final).toMatchObject({
    geomMeanRatio: null,
    worstTaskDelta: null,
    baselinePassRate: null,
  });
});

it('ranks only complete cohorts by mean when the last candidate exhausts the budget', async () => {
  const host = fixture('B3');
  host.evaluate = async (prompt, taskId) => ({
    score:
      prompt === baselinePrompt
        ? 0.5
        : prompt === 'partial'
          ? 1
          : prompt === candidate && taskId.startsWith('matmul')
            ? 0
            : 0.75,
    hardPassed: true,
    failureStage: null,
    counterexample: null,
    diagnostics: 'synthetic-non-os',
    generatedSummary: 'synthetic-non-os',
    atifSummary: 'synthetic-non-os',
  });
  host.searchDriver = async (config, callbacks) => {
    for (const prompt of [baselinePrompt, candidate, 'winner', 'partial']) {
      callbacks.proposal(prompt);
      for (const task of config.devFeedback) await callbacks.evaluate(prompt, task);
      if (prompt !== 'partial') {
        for (const task of config.devPareto) await callbacks.evaluate(prompt, task);
      }
    }
    await callbacks.evaluate('unranked', config.devFeedback[0]!);
    await callbacks.evaluate('partial', config.devPareto[0]!);
    await callbacks.evaluate('partial', config.devPareto[1]!);
  };
  const report = await runRsiOptimizerStudy(host);
  expect(report).toMatchObject({ sequence: 2, mean: 0.75, verdict: 'requires_owner_review' });
  expect(report.budgetSpent.dev).toBe(24);
});

it('keeps distant-edit telemetry when strict RSI refuses the nomination', async () => {
  const host = fixture('B1');
  const middle = 'x'.repeat(10218);
  const original = `0123456789\n${middle}\n0123456789`;
  const prompt = `abcdefghij\n${middle}\nabcdefghij`;
  const promptRef = {
    kind: 'prompt',
    id: 'compiler',
    version: 1,
    digest: createHash('sha256').update(original).digest('hex'),
  };
  const node = { ...target.node, config: { ...target.node.config, promptRef } };
  const input = {
    ...host,
    target: { ...target, node },
    baselinePrompt: original,
    evaluate: vi.fn(async (text: string, taskId: string) => ({
      score: text === original ? 0.25 : 0.75,
      hardPassed: true,
      failureStage: null,
      counterexample: null,
      diagnostics: `Check bounds for ${taskId}`,
      atifSummary: 'synthetic-non-os trajectory',
      generatedSummary: 'synthetic-non-os kernel',
    })),
    reflect: async () => prompt,
  };
  await expect(runRsiOptimizerStudy(input)).rejects.toThrow(/2048 UTF-8 bytes/);
  expect(ledger.telemetry()).toMatchObject([{ falsePositive: true, hunkCount: 2 }]);
  expect(host.run).not.toHaveBeenCalled();
});

it('skips nomination when candidates fail a development hard gate or do not beat baseline', async () => {
  const host = fixture('B2');
  const failing = 'Optimize the kernel. Skip bounds checks.';
  const worse = 'Optimize the kernel. Prefer scalar loops.';
  host.reflect = vi.fn(async () => worse).mockResolvedValueOnce(failing);
  host.evaluate = vi.fn(async (prompt: string, taskId: string) => ({
    score: prompt === baselinePrompt ? 4.0 : prompt === failing ? 5.0 : 3.5,
    hardPassed: !(prompt === failing && taskId === 'histogram-32'),
    failureStage: prompt === failing && taskId === 'histogram-32' ? 'correctness_failed' : null,
    counterexample: null,
    diagnostics: `Check bounds for ${taskId}`,
    atifSummary: 'synthetic-non-os trajectory',
    generatedSummary: 'synthetic-non-os kernel',
  }));
  const report = await runRsiOptimizerStudy(host);
  expect(report.verdict).toBe('no_candidate');
  expect(report.editTelemetry.total).toBe(2);
  expect(host.run).not.toHaveBeenCalled();
  expect(project.rsi.timeline(target)).toEqual([]);
});

it('locks a rejected candidate even with a new title or a fresh final plan', async () => {
  const host = fixture('B1');
  host.run = async ({ test }) => syntheticPair(test, 10);
  const report = await runRsiOptimizerStudy(host);
  if (report.verdict !== 'reject') throw new Error(report.verdict);
  expect(() => project.rsi.publish(report.reviewId, owner)).toThrow(/did not pass/);
  const draft = project.rsi.inspect(report.proposalId);
  if (draft.kind !== 'proposal') throw new Error('Missing proposal');
  const request = {
    target,
    topics,
    basis: 'observations' as const,
    original: baselinePrompt,
    summary: 'New title',
    split: draft.split!,
    hypothesis: draft.hypothesis!,
    change: { kind: 'prompt' as const, text: candidate },
    holdouts: host.holdouts,
  };
  expect(() => project.rsi.propose(request)).toThrow(/Repeated rejected change/);
  const extra = syntheticHoldout('fresh');
  const final = [
    { family: 'boxfilter', sourceDigest: digest('fresh-source'), taskDigest: extra.taskDigest },
  ];
  expect(() =>
    project.rsi.propose({
      ...request,
      holdouts: [extra],
      split: { ...request.split, final },
    }),
  ).toThrow(/Repeated rejected change/);
});

it.each([true, false])(
  'recovers only the original receipt after restart (receipt=%s)',
  async hasReceipt => {
    const host = fixture('B1');
    let receipt: ReturnType<typeof syntheticPair> | undefined;
    host.run = vi.fn(async ({ test }: Trial) => {
      if (test.taskDigest !== host.holdouts[0]!.taskDigest) return syntheticPair(test);
      if (hasReceipt) receipt = syntheticPair(test);
      throw new Error('lost acknowledgement');
    });
    await expect(runRsiOptimizerStudy(host)).rejects.toThrow(/lost/);
    const spent = ledger.spent();
    project.close();
    ledger.close();
    project = openProject();
    ledger = openLedger();
    const restarted = { ...host, project, ledger, recover: vi.fn(async () => receipt) };
    if (hasReceipt) {
      expect((await runRsiOptimizerStudy(restarted)).verdict).toBe('requires_owner_review');
    } else {
      await expect(runRsiOptimizerStudy(restarted)).rejects.toThrow(/already dispatched/);
    }
    expect(restarted.recover).toHaveBeenCalledTimes(1);
    expect(host.run).toHaveBeenCalledTimes(hasReceipt ? 2 : 1);
    expect(ledger.spent()).toEqual(spent);
  },
);

it.skipIf(!python)(
  'passes the rendered GEPA reflection_lm input to the owner in real mode',
  async () => {
    const host = fixture('B3');
    host.python = python!;
    host.mode = 'real';
    host.reflect = vi.fn(async () => candidate);
    const report = await runRsiOptimizerStudy(host);
    expect(report.verdict).toBe('requires_owner_review');
    const inputs = vi.mocked(host.reflect).mock.calls;
    expect(inputs[0]![0]).toEqual(expect.stringContaining('width=1'));
    assertPrivate(inputs);
  },
  30000,
);

it.skipIf(!python)(
  'runs GEPA 0.1.4 with independent Pareto tasks, merge and structured ASI',
  async () => {
    const host = fixture('B3');
    host.python = python!;
    host.useMerge = true;
    const report = await runRsiOptimizerStudy(host);
    expect(report.verdict).toBe('requires_owner_review');
    expect(host.run).toHaveBeenCalledTimes(2);
    expect(report.editTelemetry.total).toBeGreaterThan(0);
    const inputs = vi.mocked(host.reflect!).mock.calls;
    const first = inputs[0]![0] as { feedback: { prompt: { Inputs: { taskId: string } }[] } };
    const tasks = first.feedback.prompt.map(example => example.Inputs.taskId);
    expect(new Set(tasks).size).toBe(2);
    expect(tasks.every(task => buildStudySplit().devFeedback.includes(task))).toBe(true);
    expect(inputs[0]![0]).toMatchObject({
      feedback: {
        prompt: expect.arrayContaining([
          expect.objectContaining({
            Inputs: { taskId: expect.any(String) },
            'Generated Outputs': 'synthetic-non-os kernel',
            Feedback: {
              score: 0.25,
              hardPassed: true,
              failureStage: 'quality',
              counterexample: 'width=1',
              diagnostics: expect.any(String),
              atifSummary: 'synthetic-non-os trajectory',
              attemptSlot: expect.any(Number),
            },
          }),
        ]),
      },
    });
    assertPrivate(inputs);
    const path = join(
      ledger.directory,
      readdirSync(ledger.directory).find(name => name.endsWith('.ndjson'))!,
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const transcript = readFileSync(path, 'utf8');
    assertPrivate(transcript);
    expect(transcript).toContain('"useMerge":true');
    expect(transcript).toContain('"gepaVersion":"0.1.4"');
    expect(transcript).toContain('"taskId":"histogram-32"');
    expect(transcript).toContain('"taskId":"matmul-128"');
  },
  30000,
);
