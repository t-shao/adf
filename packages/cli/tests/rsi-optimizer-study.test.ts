import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ArtifactRef,
  computeCanonicalDigest as digest,
  type EvaluationReportPayload,
  type ExecStepNode,
} from '@adf/kernel';
import { BlobStore, checkSplit, MemoryHost, withMemory } from '@adf/runtime/host';
import { MemorySaver } from '@langchain/langgraph';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { freezeWorkloads } from '../../../benchmarks/gepa-compiler-prompt/workflow.mjs';
import {
  summarizeExp2,
  summarizeReplicates,
} from '../../../benchmarks/rsi-optimizer-study/exp2.mjs';
import {
  buildReflectionPrompt,
  searchPolicyDigest,
} from '../../../benchmarks/rsi-optimizer-study/live.mjs';
import {
  classifyEditBudget,
  contiguousEditBytes,
  hunkEditStats,
  summarizeEditTelemetry,
} from '../../../benchmarks/rsi-optimizer-study/metrics.mjs';
import {
  createCompilerWorkflowRule,
  prepareRuleCompilerHoldout,
} from '../../../benchmarks/rsi-optimizer-study/rule.mjs';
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
import { captureEvaluation, type ExperimentArm } from '../../experiment/dist/index.js';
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

it('keeps final tasks out of both reflection formats after swapping partitions', () => {
  const { devFeedback } = buildStudySplit({
    devFeedback: ['boxfilter-5', 'conv1d-5'],
    final: ['histogram-64', 'matmul-64'],
  });
  const feedback = devFeedback.map(taskId => ({ taskId, diagnostics: 'Check bounds' }));
  const input = {
    candidate: { prompt: baselinePrompt },
    feedback: { prompt: feedback },
    finalSummary: marker,
  };
  for (const prompt of [
    buildReflectionPrompt(input),
    buildReflectionPrompt(JSON.stringify(feedback)),
  ]) {
    expect(prompt).toContain('boxfilter-5');
    expect(prompt).toContain('conv1d-5');
    expect(prompt).not.toMatch(/histogram|matmul|bit 7|byte >> 2|0x8080/i);
    expect(prompt).not.toContain(marker);
  }
});

it('pins the search policy across ledger reopen and rejects changed guardrails', () => {
  const searchPolicy = searchPolicyDigest();
  expect(searchPolicy).toMatch(/^[0-9a-f]{64}$/);
  expect(searchPolicyDigest()).toBe(searchPolicy);
  ledger.freeze('live', { searchPolicyDigest: searchPolicy });
  ledger.close();
  ledger = openLedger();
  ledger.freeze('live', { searchPolicyDigest: searchPolicyDigest() });
  const changed = searchPolicyDigest('Revise the entire prompt.');
  expect(changed).not.toBe(searchPolicy);
  expect(() => ledger.freeze('live', { searchPolicyDigest: changed })).toThrow(
    /Frozen study changed/,
  );
});

it('accumulates interrupted and resumed elapsed time across ledger opens', () => {
  expect(ledger.elapsedMs()).toBe(0);
  ledger.recordElapsed(1234);
  ledger.close();
  ledger = openLedger();
  ledger.recordElapsed(567);
  expect(ledger.elapsedMs()).toBe(1801);
  expect(() => ledger.recordElapsed(-1)).toThrow();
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

it.each(['B1', 'B2'] as const)(
  'resumes the first %s proposal before any new reflection',
  async arm => {
    const host = fixture(arm);
    const tasks = buildStudySplit(splitOptions).development;
    const evaluate = ledger.evaluate.bind(ledger);
    vi.spyOn(ledger, 'evaluate').mockImplementation(async (prompt, taskDigest, run) => {
      const result = await evaluate(prompt, taskDigest, run);
      if (prompt === candidate) throw new Error('interrupted after first cached task');
      return result;
    });
    host.reflect = vi.fn(async () => 'Later candidate').mockResolvedValueOnce(candidate);
    await expect(runRsiOptimizerStudy(host)).rejects.toThrow('interrupted after first cached task');
    expect(ledger.spent()).toEqual({ dev: 7, reflect: 1 });
    expect(ledger.cached(candidate, tasks[0]!.taskDigest)).toBeDefined();
    ledger.close();
    ledger = openLedger();
    const report = await runRsiOptimizerStudy({ ...host, ledger });
    const rounds = arm === 'B1' ? 1 : 2;
    expect(report).toMatchObject({
      verdict: 'requires_owner_review',
      sequence: 1,
      budgetSpent: { dev: 6 * (rounds + 1), reflect: rounds },
      searchRestarts: 0,
      searchRestarted: false,
    });
    expect(host.reflect).toHaveBeenCalledTimes(rounds);
    expect(host.run).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(host.evaluate).mock.calls;
    expect(calls.slice(7, 12).map(([prompt, task]) => [prompt, task])).toEqual(
      tasks.slice(1).map(task => [candidate, task.taskId]),
    );
    if (arm === 'B2') {
      expect(vi.mocked(host.reflect!).mock.invocationCallOrder[1]).toBeGreaterThan(
        vi.mocked(host.evaluate).mock.invocationCallOrder[11]!,
      );
    }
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
    searchRestarts: 1,
    searchRestarted: true,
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
  expect(summary).toMatchObject({ searchRestarts: 1, searchRestarted: true });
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

it('pins the rule source and thresholds and validates positive speedups synchronously', () => {
  const rule = createCompilerWorkflowRule();
  expect(rule).toMatchObject({
    id: 'native-compiler-generalization',
    revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    allowFailedBaseline: true,
    requiredMetrics: [],
  });
  expect(rule.revision).toEqual(createCompilerWorkflowRule().revision);
  expect(rule.revision).not.toEqual(createCompilerWorkflowRule({ minImprovement: 0.06 }).revision);
  expect(rule.revision).not.toEqual(
    createCompilerWorkflowRule({ maxSingleTaskRegression: 0.1 }).revision,
  );
  const passed = { passed: true, metrics: { speedup: 1 } };
  const failed = { passed: false, metrics: {} };
  expect(rule.evaluate([])).toEqual({ decision: 'reject', reason: 'no_improvement' });
  expect(rule.evaluate([{ baseline: failed, proposed: passed }])).toEqual({
    decision: 'accept',
    reason: 'repaired_without_regression',
  });
  expect(rule.evaluate([{ baseline: passed, proposed: failed }])).toEqual({
    decision: 'reject',
    reason: 'missing_proposed_speedup',
  });
  for (const metrics of [
    {},
    { speedup: 0 },
    { speedup: -1 },
    { speedup: NaN },
    { speedup: Infinity },
  ]) {
    const invalid = { passed: true, metrics };
    expect(rule.evaluate([{ baseline: passed, proposed: invalid }])).toEqual({
      decision: 'reject',
      reason: 'missing_proposed_speedup',
    });
    expect(rule.evaluate([{ baseline: invalid, proposed: passed }])).toEqual({
      decision: 'reject',
      reason: 'missing_baseline_speedup',
    });
  }
  const pair = { baseline: passed, proposed: { passed: true, metrics: { speedup: 1.05 } } };
  expect(rule.evaluate([pair]).decision).toBe('accept');
  expect(createCompilerWorkflowRule({ minImprovement: 0.06 }).evaluate([pair]).decision).toBe(
    'reject',
  );
});

type Outcome = number | NonNullable<EvaluationReportPayload['failureCategory']>;

function withOutcome(arm: ExperimentArm, outcome: Outcome): ExperimentArm {
  const evalReport = {
    ...arm.report.evalReport!,
    ...(typeof outcome === 'number'
      ? { hardGatePassed: true, metrics: { speedup: outcome } }
      : { hardGatePassed: false, metrics: {}, failureCategory: outcome }),
  };
  const report = { ...arm.report, evalReport, digest: digest(evalReport) };
  const evaluation = captureEvaluation(
    arm.candidate,
    evalReport.evalSpecDigest,
    {
      attemptId: arm.evaluation.attemptId,
      evaluator: evalReport.evaluator,
    },
    report,
  );
  return { ...arm, report, evaluation };
}

function ruleFixture(arm: StudyHost['arm'], outcomes: readonly (readonly [Outcome, Outcome])[]) {
  const host = fixture(arm);
  const registration = project.rsi.registerRule(target, createCompilerWorkflowRule());
  host.splitOptions = {
    ...splitOptions,
    final: ['boxfilter-5', 'boxfilter-7', 'conv1d-5', 'conv1d-9'].slice(0, outcomes.length),
  };
  host.holdouts = buildStudySplit(host.splitOptions).split.final.map(({ taskDigest }, index) => {
    const holdout = syntheticHoldout(`rule-${index}`);
    return {
      ...holdout,
      taskDigest,
      gate: { ...registration, evalSpecDigest: holdout.gate.evalSpecDigest },
    };
  });
  host.run = vi.fn(async ({ test }: Trial) => {
    const index = host.holdouts.findIndex(item => item.taskDigest === test.taskDigest);
    const [baseline, proposed] = outcomes[index]!;
    const pair = syntheticPair(test);
    return {
      baseline: withOutcome(pair.baseline, baseline),
      proposed: withOutcome(pair.proposed, proposed),
    };
  });
  return host;
}

const repaired = ['correctness_failed', 2] as const;
it('classifies harness exits at every phase and rejects a crashed baseline under WorkflowRule', async () => {
  const verifier = fileURLToPath(
    new URL('../../../benchmarks/rsi-optimizer-study/verify.py', import.meta.url),
  );
  const script = `
import json, runpy, sys
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

compare = runpy.run_path(sys.argv[1])["compare"]
success = CompletedProcess([], 0, b"42\\n")
def classify(phase, code):
    def execute(folder, *args, diagnostic=False):
        if folder.name == "proposal":
            calls.append(args)
            if len(calls) == phase:
                return CompletedProcess([], code, b"")
        return success

    calls = []
    def build(name, *args):
        return Path(name), success

    with patch.dict(compare.__globals__, build=build, execute=execute):
        report, detail = compare({}, {"rows": 1, "width": 1}, b"", b"", [])
    if code != 1:
        assert report["summary"] == "execution_aborted"
        assert "execution_aborted" in detail and str(code) in detail
    return report["failureCategory"]

print(json.dumps([[classify(phase, code) for code in (139, -11, 2, 42, 1)] for phase in (1, 2, 3)]))
`;
  const categories = JSON.parse(
    execFileSync(python ?? 'python3', ['-B', '-c', script, verifier], { encoding: 'utf8' }),
  );
  const expected = [...Array(4).fill('other'), 'correctness_failed'];
  expect(categories).toEqual([expected, expected, expected]);
  expect(createCompilerWorkflowRule().allowFailedBaseline).toBe(true);
  const host = ruleFixture('B1', [[categories[0][0], 2]]);
  const report = await runRsiOptimizerStudy(host);
  if (report.verdict !== 'reject') throw new Error(report.verdict);
  expect(project.rsi.inspect(report.reviewId)).toMatchObject({
    results: [{ reason: 'baseline_hard_gate_failed' }],
  });
});

it.each([
  [
    'repaired_without_regression',
    'requires_owner_review',
    [repaired, repaired, [1, 1.0012], [1, 1.0658]],
  ],
  [
    'baseline_hard_gate_failed',
    'reject',
    [
      ['candidate_compile_error', 2],
      [1, 1.06],
    ],
  ],
  [
    'proposed_hard_gate_failed',
    'reject',
    [
      [1, 1.06],
      [1, 'correctness_failed'],
    ],
  ],
  ['task_regression', 'reject', [repaired, [1, 0.94]]],
  ['speedup_regression', 'reject', [repaired, [1, 0.95]]],
  [
    'no_improvement',
    'reject',
    [
      [1, 1.02],
      [2, 2.04],
    ],
  ],
  [
    'geom_mean_improved',
    'requires_owner_review',
    [
      [1, 1.06],
      [2, 2.12],
    ],
  ],
  [
    'missing_proposed_speedup',
    'reject',
    [
      [1, 0],
      [1, 1.06],
    ],
  ],
  [
    'missing_baseline_speedup',
    'reject',
    [
      [0, 1],
      [1, 1.06],
    ],
  ],
] as const)(
  'applies the registered workflow rule to the verified roster: %s',
  async (reason, verdict, outcomes) => {
    const host = ruleFixture('B1', outcomes);
    const report = await runRsiOptimizerStudy(host);
    if (report.verdict === 'no_candidate') throw new Error(report.verdict);
    expect(report.verdict).toBe(verdict);
    const review = project.rsi.inspect(report.reviewId);
    if (review.kind !== 'review') throw new Error('Missing review');
    expect(review.results.map(result => result.reason)).toEqual(outcomes.map(() => reason));
    expect(host.run).toHaveBeenCalledTimes(outcomes.length);
  },
);

it('reports a fresh B3 search after interruption and reuses completed evaluations', async () => {
  const host = fixture('B3');
  host.searchDriver = vi.fn(async (config, callbacks) => {
    const task = config.devFeedback[0]!;
    const feedback = await callbacks.evaluate(baselinePrompt, task);
    if (config.reflectionRemaining === 2) {
      callbacks.proposal(await callbacks.reflect(feedback));
      await callbacks.evaluate(candidate, task);
      throw new Error('interrupted after first reflection');
    }
    expect(config.reflectionRemaining).toBe(1);
    await callbacks.evaluate(candidate, task);
    return { gepaBest: { prompt: candidate } };
  });
  await expect(runRsiOptimizerStudy(host)).rejects.toThrow('interrupted after first reflection');
  expect(ledger.spent()).toEqual({ dev: 2, reflect: 1 });
  ledger.close();
  ledger = openLedger();
  const report = await runRsiOptimizerStudy({ ...host, ledger });
  expect(report).toMatchObject({
    verdict: 'requires_owner_review',
    sequence: 1,
    searchRestarts: 1,
    searchRestarted: true,
    budgetSpent: { dev: 12, reflect: 1 },
  });
  expect(host.searchDriver).toHaveBeenCalledTimes(2);
  expect(host.evaluate).toHaveBeenCalledTimes(12);
  expect(await runRsiOptimizerStudy({ ...host, ledger })).toEqual(report);
  expect(host.run).toHaveBeenCalledTimes(2);
});

it('limits injected B1-GEPA to one reflection and completes the development roster after restart', async () => {
  const host = ruleFixture('B1-GEPA', [repaired, [1, 1.01]]);
  host.useMerge = true;
  host.searchDriver = vi.fn(async (config, callbacks) => {
    expect(config).toMatchObject({
      devFeedback: buildStudySplit().devFeedback,
      devPareto: splitOptions.devPareto,
      reflectionMinibatchSize: 2,
      useMerge: false,
      reflectionRemaining: 1,
    });
    const feedback = await callbacks.evaluate(baselinePrompt, config.devFeedback[0]!);
    callbacks.proposal(await callbacks.reflect(feedback));
    await expect(callbacks.reflect(feedback)).rejects.toThrow(/budget/);
    throw new Error('interrupted after proposal');
  });
  await expect(runRsiOptimizerStudy(host)).rejects.toThrow('interrupted after proposal');
  ledger.close();
  ledger = openLedger();
  const report = await runRsiOptimizerStudy({ ...host, ledger });
  expect(report).toMatchObject({
    verdict: 'requires_owner_review',
    sequence: 1,
    budgetSpent: { dev: 12, reflect: 1 },
  });
  expect(host.reflect).toHaveBeenCalledTimes(1);
  expect(host.searchDriver).toHaveBeenCalledTimes(1);
  expect(report).toMatchObject({ searchRestarts: 0, searchRestarted: false });
  expect(host.run).toHaveBeenCalledTimes(2);
  const prompts = vi.mocked(host.evaluate).mock.calls.map(([prompt]) => prompt);
  expect(prompts).toEqual([...Array(6).fill(baselinePrompt), ...Array(6).fill(candidate)]);
});

it.skipIf(!python)(
  'uses the GEPA 0.1.4 rendered first reflection and workflow review for B1-GEPA',
  async () => {
    const host = ruleFixture('B1-GEPA', [repaired, [1, 1.01]]);
    host.python = python!;
    host.mode = 'real';
    host.useMerge = true;
    const report = await runRsiOptimizerStudy(host);
    expect(report).toMatchObject({
      verdict: 'requires_owner_review',
      sequence: 1,
      budgetSpent: { dev: 12, reflect: 1 },
    });
    expect(host.reflect).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('width=1'));
    expect(host.run).toHaveBeenCalledTimes(2);
    const path = join(
      ledger.directory,
      readdirSync(ledger.directory).find(name => name.endsWith('.ndjson'))!,
    );
    const transcript = readFileSync(path, 'utf8');
    assertPrivate(transcript);
    expect(transcript).toContain('"useMerge":false');
    expect(transcript).toContain('"reflectionRemaining":1');
    expect(transcript).toContain('"gepaVersion":"0.1.4"');
  },
  30000,
);

it('pools task ratios and edit counts across replicates and retains missing nominations', () => {
  const passed = (speedup: number) => ({ hardGatePassed: true, speedup });
  const failed = { hardGatePassed: false, speedup: null };
  const baseline = { sequence: 0, scores: { a: 1 }, hardPassed: { a: true } };
  const report = {
    arm: 'B1-GEPA' as const,
    status: 'reviewed',
    verdict: 'requires_owner_review',
    sequence: 1,
    budgetSpent: { dev: 12, reflect: 1 },
    elapsedMs: 100,
    searchRestarts: 0,
    searchRestarted: false,
    editTelemetry: { entries: [], ...summarizeEditTelemetry([classifyEditBudget('a', 'b')]) },
    developmentResults: [baseline, { ...baseline, sequence: 1 }],
    finalRuns: 2,
    finalResults: [
      { taskId: 'a', baseline: failed, proposed: passed(2) },
      { taskId: 'b', baseline: passed(1), proposed: passed(2) },
    ],
  };
  const second = {
    ...report,
    verdict: 'reject',
    finalResults: [
      { taskId: 'a', baseline: passed(1), proposed: passed(1) },
      { taskId: 'b', baseline: passed(2), proposed: passed(1) },
    ],
  };
  const empty = {
    ...report,
    status: 'no_candidate',
    verdict: 'no_candidate',
    developmentResults: [baseline],
    finalRuns: 0,
    finalResults: [],
    editTelemetry: {
      ...report.editTelemetry,
      total: 2,
      strictAllowed: 1,
      falsePositives: 1,
      falsePositiveRate: 0.5,
    },
  };
  const summaries = [report, second, empty].map(run =>
    summarizeExp2([run, { ...empty, arm: 'B0' }]),
  );
  const [aggregate, control] = summarizeReplicates(summaries);
  expect(aggregate).toEqual({
    arm: 'B1-GEPA',
    replicates: 3,
    nominatedCount: 2,
    nominationRate: 2 / 3,
    acceptedCount: 1,
    acceptRate: 1 / 3,
    selectedSequences: [1, 1, null],
    totalBudgetSpent: { dev: 36, reflect: 3 },
    totalElapsedMs: 300,
    editTelemetry: { total: 4, strictAllowed: 3, falsePositives: 1, falsePositiveRate: 0.25 },
    final: {
      totalTasks: 4,
      baselinePassed: 3,
      proposedPassed: 4,
      baselinePassRate: 0.75,
      proposedPassRate: 1,
      netPassGain: 1,
      paired: 3,
      geomMeanRatio: 1,
      worstTaskDelta: -0.5,
    },
  });
  expect(control).toMatchObject({
    arm: 'B0',
    nominatedCount: 0,
    acceptedCount: 0,
    selectedSequences: [null, null, null],
    final: {
      totalTasks: 0,
      baselinePassRate: null,
      proposedPassRate: null,
      geomMeanRatio: null,
      worstTaskDelta: null,
    },
  });
});

it('freezes a compiler rule checkpoint and recovers verified terminal arms without dispatch', async () => {
  const host = fixture('B1');
  host.splitOptions = {
    ...splitOptions,
    final: ['boxfilter-5'],
    useSourceDigestAsTaskDigest: true,
  };
  const source: ArtifactRef = {
    id: 'source',
    kind: 'file',
    version: 1,
    digest: sample('boxfilter-5').sourceDigest,
    parents: [],
    producerAttemptId: null,
  };
  const blobs = new BlobStore(join(directory, 'holdout'));
  const workload = freezeWorkloads({ version: 'synthetic-non-os' }, 'fixture').holdout;
  for (const text of [workload.manifest, workload.testSet, workload.expected, workload.verifier]) {
    await blobs.putBytes(Buffer.from(text));
  }
  const evalSpecDigest = workload.digest;
  const evaluator = { id: 'shell-evaluator', version: 1 };
  const generate: ExecStepNode = {
    ...target.node,
    config: { sandbox: 'workspace-write', promptRef: target.node.config.promptRef },
  };
  host.target = { ...target, node: generate };
  const evaluate: ExecStepNode = {
    ...generate,
    runner: evaluator,
    config: {
      candidatePort: 'candidate',
      reportOutputPort: 'report',
      evalSpecDigest,
      passOutcome: 'ok',
      failOutcome: 'ok',
    },
  };
  const artifacts = new Map([[source.digest, source]]);
  const speedups = new Map<string, number>();
  const executeStep = vi.fn(
    async ({
      role,
      inputs,
      node,
    }: {
      role: string;
      inputs: Record<string, ArtifactRef>;
      node: ExecStepNode;
    }) => {
      const attemptId = `synthetic-non-os-${role}-${artifacts.size}`;
      const envelopeDigest = digest(attemptId);
      const id = {
        prepare_baseline: 'baseline',
        generate: 'candidate',
        evaluate: 'report',
        consume_winner: 'consumed',
      }[role]!;
      const parent = Object.values(inputs)[0]!;
      const evalReport =
        role === 'evaluate'
          ? {
              candidatePointer: parent,
              generatorEnvelopeDigest: digest(parent.producerAttemptId),
              evaluator: { ...evaluator, envelopeDigest },
              evalSpecDigest,
              hardGatePassed: true,
              metrics: { speedup: speedups.get(parent.digest)! },
            }
          : undefined;
      const artifact: ArtifactRef = {
        id,
        version: 1,
        kind: evalReport ? 'eval-report' : 'file',
        producerAttemptId: attemptId,
        parents: [parent],
        digest: role === 'consume_winner' ? parent.digest : digest(evalReport ?? attemptId),
        ...(evalReport && { evalReport }),
      };
      if (role === 'generate') {
        speedups.set(artifact.digest, digest(node) === digest(generate) ? 1 : 1.06);
      }
      if (role !== 'consume_winner') artifacts.set(artifact.digest, artifact);
      return { attemptId, envelopeDigest, outcome: 'ok', outputs: { [id]: artifact } };
    },
  );
  const input = {
    worker: {
      executeStep,
      resolveArtifact: async (ref: { digest: string }) => artifacts.get(ref.digest)!,
    },
    blobs,
    checkpointer: new MemorySaver(),
    target: host.target,
    source,
    controlsDigest: digest('synthetic-non-os-controls'),
    nodes: { prepareBaseline: generate, generate, evaluate, consumeWinner: generate },
    objective: { metric: 'speedup', direction: 'maximize' } as const,
    gate: {
      ...project.rsi.registerRule(host.target, createCompilerWorkflowRule()),
      evalSpecDigest,
    },
  };
  await expect(
    prepareRuleCompilerHoldout({
      ...input,
      worker: { ...input.worker, archive: { deployment: 'unisolated' } },
    }),
  ).rejects.toThrow(/standard/);
  const memory = await project.freeze(
    {
      runId: 'writable-memory',
      workflow: target.workflow,
      roles: { [target.role]: target.node },
    },
    blobs,
  );
  await expect(prepareRuleCompilerHoldout({ ...input, memory })).rejects.toThrow(/writable/);
  const traced = { ...generate, config: { ...generate.config, trajectory: 'development' } };
  await expect(
    prepareRuleCompilerHoldout({ ...input, nodes: { ...input.nodes, generate: traced } }),
  ).rejects.toThrow(/trajectory/);
  const comparison = await prepareRuleCompilerHoldout(input);
  expect(executeStep).toHaveBeenCalledTimes(1);
  host.holdouts = [comparison.holdout];
  host.run = async ({ proposalId }) => {
    await expect(comparison.recover(proposalId, project.rsi)).rejects.toThrow(/terminal evidence/);
    expect(executeStep).toHaveBeenCalledTimes(1);
    return comparison.run(project.rsi, proposalId);
  };
  const report = await runRsiOptimizerStudy(host);
  if (report.verdict !== 'requires_owner_review') throw new Error(report.verdict);
  const dispatches = executeStep.mock.calls.length;
  const replay = await prepareRuleCompilerHoldout(input);
  const pair = await replay.recover(report.proposalId, project.rsi);
  expect(pair.proposed.evaluation.metrics.speedup).toBe(1.06);
  expect(await replay.run(project.rsi, report.proposalId)).toEqual(pair);
  expect(executeStep).toHaveBeenCalledTimes(dispatches);
  const variants = project.rsi.variants(host.target, report.proposalId);
  const changed = { ...variants.tests[0]!, experimentDigest: digest('changed') };
  await expect(
    replay.recover(report.proposalId, { variants: () => ({ ...variants, tests: [changed] }) }),
  ).rejects.toThrow(/experiment mismatch/);
  await expect(
    replay.recover(report.proposalId, {
      variants: () => ({ ...variants, proposed: variants.baseline }),
    }),
  ).rejects.toThrow(/variant mismatch/);
  expect(executeStep).toHaveBeenCalledTimes(dispatches);
});
