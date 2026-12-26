import { taskNode } from '@adf/runtime/host';
import type { StateSnapshot } from '@langchain/langgraph';
import { expect, it } from 'vitest';
import { visitAncestry } from '../src/analysis/checkpoint-history.js';
import { historyTrend, rounds } from '../src/analysis/trend.js';
import { WorkflowTrace } from '../src/analysis/workflow-map.js';
import { inputIdentity } from '../src/task-request.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { compilerOptExecution } from '../src/templates/compiler-opt.js';
import { inputName, materialName, nodeInfo, roleName } from '../src/templates/presentation.js';
import { finalGeneration, templateBindings } from '../src/templates/registry.js';
import type { Experience, RunDetail, StepEvidence } from '../src/web/contracts.js';
import { compare, detail, summarize, type ViewedRun } from '../src/web/projection.js';
import { tickIndexes, tickLabels } from '../src/web/ui/chart.js';
import { insights, pair } from '../src/web/ui/compare.js';
import { stepState } from '../src/web/ui/detail.js';
import { inRoundOrder, primaryInsights, readCount } from '../src/web/ui/experience.js';
import { decode, downloadName, tableData } from '../src/web/ui/files.js';
import {
  baselineComparison,
  description,
  goal,
  number,
  phaseName,
  roundLabel,
  selectedRound,
  title,
  tone,
  workflowInfo,
} from '../src/web/ui/language.js';
import { storageStatus } from '../src/web/ui/learning.js';
import { filterRuns, preferred } from '../src/web/ui/lists.js';
import { interval } from '../src/web/ui/measurements.js';
import {
  feedbackSummary,
  guidance,
  readingText,
  scenarioLabel,
  sourceLabel,
  uncertaintyLabel,
} from '../src/web/ui/memory-text.js';
import { activitySummary } from '../src/web/ui/records.js';
import { changes, diffContext } from '../src/web/ui/rounds.js';
import { explanation, groups, initialStep } from '../src/web/ui/timeline.js';
import { alignTrend, trendScale } from '../src/web/ui/trend-plot.js';
import { visits } from '../src/web/ui/workflow-path.js';
import { inspectHistory } from '../src/workflow-inspection.js';

function snapshot(
  id: string,
  parent: string | undefined,
  stage: string,
  values: object = {},
): StateSnapshot {
  const config = (checkpoint: string) => ({ configurable: { checkpoint_id: checkpoint } });
  return {
    values,
    next: stage ? [stage] : [],
    config: config(id),
    parentConfig: parent ? config(parent) : undefined,
    tasks: [],
  };
}

async function* history(...events: StateSnapshot[]) {
  yield* events;
}

it('projects the observed LangGraph path without counting a pending approval or an unrelated branch', async () => {
  const compiled = {
    async getGraphAsync() {
      return {
        nodes: { analyze: { private: 'host-only' }, review: {}, report: {}, __end__: {} },
        edges: [
          { source: 'analyze', target: 'review', data: 'host-only' },
          { source: 'review', target: 'report', conditional: true },
          { source: 'report', target: '__end__' },
        ],
        drawMermaid: () => 'graph TD',
      };
    },
  };
  const begin = {
    ...snapshot('hidden-root', undefined, 'analyze', { code: 'host-only' }),
    next: ['analyze', 'analyze'],
  };
  const review = snapshot('hidden-review', 'hidden-root', 'review');
  const pending = snapshot('hidden-head', 'hidden-review', 'report');
  const other = snapshot('hidden-fork', 'hidden-root', 'report');
  const all = () => history(pending, other, review, begin);
  const project = async (head: StateSnapshot, load: typeof all) => {
    const trace = await WorkflowTrace.open(compiled);
    const complete = await visitAncestry(head, load(), (parent, child) => {
      trace?.record(parent, child);
      return true;
    });
    return trace?.finish(head, !complete);
  };
  const truncated = await project(pending, () => history(pending, review));
  expect(truncated).toMatchObject({ partial: true, steps: [{ nodes: ['review'] }] });
  const flow = (await project(pending, all))!;
  expect(flow).toMatchObject({
    partial: false,
    steps: [{ nodes: ['analyze', 'analyze'] }, { nodes: ['review'] }],
    next: ['report'],
  });
  expect(JSON.stringify(flow)).not.toMatch(/hidden-|host-only|checkpoint_id/);
  const trace = visits(flow, 2);
  expect(trace.nodes).toEqual(
    new Map([
      ['analyze', 2],
      ['review', 1],
    ]),
  );
  expect(trace.edges).toEqual(new Map([['analyze/review', 1]]));
  const done = snapshot('final', 'hidden-head', '');
  const delivered = (await project(done, () => history(done, pending, other, review, begin)))!;
  expect(visits(delivered, 2).nodes.has('__end__')).toBe(false);
  expect(visits(delivered, 3).edges.get('report/__end__')).toBe(1);
  const failed = {
    async getGraphAsync(): Promise<never> {
      throw new Error('unavailable');
    },
  };
  expect(await WorkflowTrace.open(failed)).toBeUndefined();
});

it('aligns unequal searches by the actual round, with no carry forward', () => {
  const first = { round: 1, metrics: null };
  const third = { round: 3, metrics: null };
  const columns = alignTrend([{ points: [first] }, { points: [first, third] }]);
  expect(columns.map(column => column.round)).toEqual([1, 3]);
  expect(columns[1]?.points).toEqual([undefined, third]);
});

it('keeps axis labels legible for near ties and zero', () => {
  const close = trendScale([0.99543, 0.99894, 1]);
  expect(new Set(close.labels).size).toEqual(close.ticks.length);
  const tied = trendScale([1, 1 + Number.EPSILON]);
  expect(tied.ticks).toEqual([1, 1 + Number.EPSILON]);
  expect(tied.labels[0]).not.toBe(tied.labels[1]);
  expect(tied.y(1)).toBeGreaterThan(tied.y(1 + Number.EPSILON));
  expect(trendScale([0, 0]).y(0)).toBe(99);
});

it('follows only the observed checkpoint ancestry and omits failed or missing scores', async () => {
  const begin = snapshot('begin', undefined, 'generate');
  const first = snapshot('first', 'begin', 'evaluate', { iteration: 1 });
  const failed = snapshot('failed', 'first', 'select', {
    iteration: 1,
    evaluation: { hardPassed: false, metrics: { bytes: 4, hidden: 3 } },
  });
  const next = snapshot('next', 'failed', 'generate', { iteration: 1 });
  const otherBranch = snapshot('other', 'first', 'verify', { iteration: 30 });
  const second = snapshot('second', 'next', 'evaluate', { iteration: 2 });
  const chosen = snapshot('chosen', 'second', 'select', {
    iteration: 2,
    evaluation: { hardPassed: true, metrics: { bytes: 211, hidden: 42 } },
  });
  const head = snapshot('head', 'chosen', 'consume', { iteration: 2, incumbent: { score: 211 } });
  const result = await inspectHistory(
    head,
    history(head, chosen, second, otherBranch, next, failed, first, begin),
    'bytes',
  );
  expect(result.partial).toBe(false);
  expect(result.events).toStrictEqual([
    { stage: 'generate', round: 1, result: 'completed' },
    { stage: 'evaluate', round: 1, result: 'failed' },
    { stage: 'select', round: 1, result: 'completed' },
    { stage: 'generate', round: 2, result: 'completed' },
    { stage: 'evaluate', round: 2, result: 'passed', score: 211 },
    { stage: 'select', round: 2, result: 'completed', best: 211 },
  ]);
  expect(groups(result)).toStrictEqual([
    { round: 1, indexes: [0, 1, 2] },
    { round: 2, indexes: [3, 4, 5] },
  ]);
  expect(rounds(result.events)).toStrictEqual([
    { index: 1, round: 1, value: undefined },
    { index: 4, round: 2, value: 211 },
  ]);
  expect(initialStep(result.events)).toBe(4);
  expect(initialStep(result.events, result.events[1])).toBe(1);
  const partial = await inspectHistory(head, history(head, chosen, second), 'missing');
  expect(partial.partial).toBe(true);
  expect(partial.events[0]).toStrictEqual({ stage: 'evaluate', round: 2, result: 'invalid' });
  expect(initialStep(partial.events, result.events[1])).toBe(0);
});

it('reports only known checkpoint intervals, even across a clock reversal', async () => {
  const first = { ...snapshot('a', undefined, 'reproduce'), createdAt: '2026-09-28T10:00:00Z' };
  const second = { ...snapshot('b', 'a', 'diagnose'), createdAt: '2026-09-28T10:00:00.140Z' };
  const last = { ...snapshot('c', 'b', 'review'), createdAt: '2026-09-28T09:59:40Z' };
  const result = await inspectHistory(last, history(second, first));
  expect(result.events[0]?.intervalMs).toBe(140);
  expect(result.events[1]).not.toHaveProperty('intervalMs');
});

it('fits every supported round count while retaining first and last axis labels', () => {
  for (let count = 1; count <= 64; count++) {
    const ticks = tickIndexes(count);
    expect(ticks[0]).toBe(0);
    expect(ticks.at(-1)).toBe(count - 1);
    expect(new Set(ticks).size).toBe(Math.min(count, 6));
  }
});

it('reports actual recall counts independently of available entries and preserves uncertainty', () => {
  const role: Experience['roles'][number] = {
    role: 'generate',
    entries: 3,
    suggestions: 1,
    corrections: 1,
    retrieval: 'local',
  };
  const activity = { ...role, reads: 1, feedback: 2 };
  expect(activitySummary({ partial: false, roles: [role] })).toBe('使用量未知');
  expect(activitySummary({ partial: true, roles: [activity] })).toBe('仅有部分记录');
  expect(activitySummary({ partial: false, roles: [activity] })).toBe('查阅 1 次 · 新增 2 条记录');
  expect(activitySummary({ partial: false, roles: [activity, { ...activity, role: 'fix' }] })).toBe(
    '2 个角色共查阅 2 次 · 新增 4 条记录',
  );
});

it('preserves literal export values and declines ambiguous tables and binary data', async () => {
  const rows = tableData('编号,内容\r\nA102,189\r\nA101,<script>\r\n');
  expect(rows?.rows).toEqual([
    ['A102', '189'],
    ['A101', '<script>'],
  ]);
  const json = tableData('[{"id":1, "name":"亚 麻"}, {"name":"a, b","id":2}]');
  expect(json?.rows).toEqual([
    ['1', '亚 麻'],
    ['2', 'a, b'],
  ]);
  for (const text of [
    'id,id\n1,2',
    'a,b\n"a,b",c',
    'a,b\n1,2,3',
    '[{"id":1,"id":2}]',
    '[{"id":1},{"name":2}]',
    '[{"id":9007199254740993}]',
    '[{"nested":{"id":1}}]',
    `key,data\n${'1,2\n'.repeat(101)}`,
  ])
    expect(tableData(text)).toBeUndefined();
  await expect(decode(new Blob(['not\0text']))).rejects.toThrow();
  await expect(decode(new Blob([new Uint8Array([255])]))).rejects.toThrow();
});

it('names downloads consistently and avoids spreadsheet extensions on active or ambiguous cells', () => {
  const run = { title: '订单 / 核对', updated: '2026-11-02T09:24:15' };
  const prefix = '订单-核对-修复文件-20261102-092415.';
  const name = (text?: string) => downloadName(run, '修复文件', text);
  expect(name('编号,金额（元）,更新时间\nA102,189,10:42')).toBe(`${prefix}csv`);
  expect(name('[{"id":1}]')).toBe(`${prefix}json`);
  expect(name('{"report":true}')).toBe(`${prefix}json`);
  expect(name()).toBe(`${prefix}bin`);
  for (const value of ['=SUM(1)', '+123', ' -1', '@link', '\t=42', 'x;=42', '<html>'])
    expect(name(`id,value\nrow,${value}`)).toBe(`${prefix}txt`);
  expect(downloadName({ title: '../' }, '诊断', 'message')).toBe('诊断.txt');
});

function run(id: string, score: number): ViewedRun {
  const status = {
    runId: id,
    workflow: 'compiler-opt' as const,
    status: score <= 211 ? 'target_met' : 'budget_exhausted',
    executions: { truncated: false, entries: [] },
    winner: { score },
    consumed: { digest: 'candidate' },
  };
  const inspection: ViewedRun['inspection'] = {
    source: 'input',
    evaluator: 'rule',
    definition: id,
    limit: 5,
    iteration: 5,
    objective: { metric: 'bytes', direction: 'minimize', target: 211 },
    next: undefined,
    error: false,
    history: undefined,
    at: undefined,
  };
  const summary = summarize({ status, inspection }, { id, title: '索引压缩' }, false, 'session');
  return { status, inspection, summary };
}

it('shares trend projections across runs without overlaying incompatible or incomplete evidence', () => {
  const withHistory = (id: string, value: number): ViewedRun => {
    const view = run(id, value);
    return {
      ...view,
      inspection: {
        ...view.inspection,
        history: {
          partial: false,
          events: [
            { stage: 'evaluate', round: 1, result: 'failed', score: -999 },
            { stage: 'evaluate', round: 2, result: 'passed', score: value },
            { stage: 'evaluate', round: 3, result: 'passed', score: Number.NaN },
          ],
        },
      },
    };
  };
  const left = withHistory('prior', 100);
  const right = withHistory('current', 0);
  const paired = compare(left, right);
  expect(paired.trends?.[1]).toMatchObject({
    metrics: [{ unit: '字节', target: 211, direction: 'minimize' }],
    points: [
      { round: 1, metrics: { value: null } },
      { round: 2, metrics: { value: 0 }, selected: true },
      { round: 3, metrics: { value: null } },
    ],
  });
  const labels = { bytes: { label: '输出大小', unit: 'KiB' } };
  const incompatible = compare(left, { ...right, summary: { ...right.summary, labels } });
  expect(incompatible.trends).toBeUndefined();
  expect(incompatible.delta).toBeUndefined();
  expect(insights(incompatible)).toContain('单位不同');
  expect(
    compare(left, { ...right, inspection: { ...right.inspection, source: 'another input' } })
      .trends,
  ).toBeUndefined();
  const partial = { ...right.inspection.history!, partial: true };
  expect(
    compare(left, { ...right, inspection: { ...right.inspection, history: partial } }).trends,
  ).toBeUndefined();
  expect(historyTrend(right.summary, partial)?.points.some(point => point.selected)).toBe(false);
  const complete = right.inspection.history!;
  for (const chart of [
    historyTrend({ ...right.summary, delivery: 'failed' }, complete),
    historyTrend({ ...right.summary, phase: 'cancelled' }, complete),
    historyTrend(right.summary, { ...complete, rounds: [] }),
  ])
    expect(chart?.points.some(point => point.selected)).toBe(false);
  const scale = trendScale([-Number.MAX_VALUE, 0, Number.MAX_VALUE]);
  expect(scale.ticks.every(value => Number.isFinite(scale.y(value)))).toBe(true);
  expect(scale.y(0)).toBeCloseTo(98.5);
});

it('marks a published winner only when the evidence agrees, even with tied scores', () => {
  const summary = run('same', 211).summary;
  const events: StepEvidence[] = [1, 2].map(round => ({
    round,
    stage: 'evaluate',
    result: 'passed',
    score: 211,
  }));
  const evidence = [
    { round: 2, selected: true, verdict: 'passed' as const, candidate: 'published' },
  ];
  const history = { events, rounds: evidence, partial: false };
  const points = (digest: string) =>
    historyTrend(summary, history, [{ kind: 'candidate', digest }])?.points;
  expect(
    points('published')
      ?.filter(point => point.selected)
      .map(point => point.round),
  ).toEqual([2]);
  expect(points('different')?.some(point => point.selected)).toBe(false);
  const inherited = {
    ...summary,
    origin: { mode: 'state' as const, parent: 'old', offset: 3, round: 3 },
  };
  expect(
    historyTrend(inherited, { events, partial: false })?.points.some(point => point.selected),
  ).toBe(false);
});

it('keeps repair timing and shared node names specific to the workflow', () => {
  expect(nodeInfo('bug-triage', 'review').label).toBe('确认诊断');
  expect(nodeInfo('unregistered', 'review').label).toBe('review');
  const repair = { id: 'case', title: '修复', workflow: 'bug-triage', phase: 'verified' as const };
  const chart = historyTrend(repair, {
    partial: false,
    events: [
      { stage: 'fix', result: 'completed', round: 1, intervalMs: 0 },
      { stage: 'verify', result: 'failed', round: 1 },
      { stage: 'fix', result: 'completed', round: 2, intervalMs: 43 },
      { stage: 'verify', result: 'passed', round: 2, intervalMs: 37 },
    ],
  });
  expect(chart?.metrics.map(metric => metric.node)).toEqual(['fix', 'verify']);
  expect(chart?.points).toEqual([
    { round: 1, metrics: { fix: 0, verify: null }, note: '验证未通过' },
    { round: 2, metrics: { fix: 43, verify: 37 }, note: '验证通过' },
  ]);
  expect(
    historyTrend(repair, {
      partial: false,
      events: [{ stage: 'verify', result: 'passed', round: 1 }],
    }),
  ).toBeUndefined();
});

it('keeps prior rounds separate from the active step and handles a declined retry', () => {
  const events: StepEvidence[] = [
    { stage: 'prepare', result: 'completed' },
    { stage: 'generate', round: 1, result: 'completed' },
    { stage: 'evaluate', round: 1, result: 'passed', score: 332 },
    { stage: 'select', round: 1, result: 'completed', best: 332 },
  ];
  const current: RunDetail = {
    ...run('id', 332).summary,
    phase: 'waiting_approval',
    stage: 'generate',
    iteration: 1,
    canCancel: true,
    canResume: false,
    outputs: [],
    history: { partial: false, events },
  };
  expect(roundLabel(current)).toBe('轮次 2 / 5');
  expect(stepState(current, 'prepare')).toBe('done');
  expect(stepState(current, 'generate')).toBe('current');
  expect(stepState(current, 'evaluate')).toBe('future');
  expect(stepState(current, 'select')).toBe('future');
  events.push({ stage: 'generate', round: 2, result: 'declined' });
  expect(initialStep(events)).toBe(4);
  const declined = { ...current, phase: 'rejected' as const };
  expect(stepState(declined, 'generate')).toBe('failed');
  expect(stepState(declined, 'evaluate')).toBe('future');
  expect(
    explanation(current, { stage: 'evaluate', round: 2, result: 'passed', score: 292 }),
  ).toContain('减少 40 字节');
  expect(
    explanation(current, { stage: 'evaluate', round: 3, result: 'passed', score: 292 }),
  ).not.toContain('上一轮');
  expect(interval(87746)).toBe('1 分 27 秒');
  expect(interval(144)).toBe('144 毫秒');
});

it('only compares like-for-like delivered scores and preserves an explicit selection', () => {
  const left = run('quick', 332);
  const right = run('full', 211);
  const result = compare(left, right);
  expect(result.delta).toBe(-121);
  expect(insights(result)).toContain('36.4%');
  expect(insights(compare(right, left))).toContain('57.3%');
  expect(insights(compare(run('zero', 0), right))).not.toContain('%');
  expect(phaseName(left.summary)).toBe('未达目标');
  expect(tone(left.summary)).not.toBe('good');
  expect(description(left.summary)).toContain('还需减少 121 字节');
  const maximized = {
    ...left.summary,
    objective: { metric: '得分', direction: 'maximize' as const, target: 400 },
  };
  expect(description(maximized)).toContain('还需增加 68');
  const events: StepEvidence[] = [{ stage: 'evaluate', round: 1, result: 'passed', score: 412 }];
  expect(description({ ...right.summary, history: { events, partial: false } })).toContain(
    '减少 201 字节（48.8%）',
  );
  expect(description({ ...right.summary, history: { events, partial: true } })).not.toContain(
    '相比',
  );
  events[0]!.result = 'failed';
  expect(description({ ...right.summary, history: { events, partial: false } })).not.toContain(
    '相比',
  );
  const { comparisonGroup, ...unscored } = left.summary;
  const waiting = { ...unscored, id: 'waiting', phase: 'waiting_approval' as const };
  expect(comparisonGroup).toBe(right.summary.comparisonGroup);
  expect(result.same).toMatchObject({ memory: null, releases: null });
  const runs = [waiting, right.summary, left.summary];
  const all = { query: '', status: 'all' };
  expect(preferred(runs, all)).toBe(waiting);
  expect(preferred(runs, all, 'full')).toBe(right.summary);
  expect(preferred(runs, { ...all, status: 'short' }, 'full')).toBe(left.summary);
  expect(preferred(runs, { ...all, query: 'unmatched' })).toBeUndefined();
  expect(pair(runs)).toStrictEqual({ left: 'quick', right: 'full' });
  expect(pair(runs, 'waiting', 'quick')).toStrictEqual({ left: 'quick', right: 'waiting' });
  expect(filterRuns(runs, { query: '压缩', status: 'short' })).toEqual([left.summary]);
  const repeated = { ...right.summary, id: 'repeat', profile: 'full' };
  const full = { ...right.summary, profile: 'full' };
  const unrelated = { ...left.summary, id: 'other', comparisonGroup: 'unrelated' };
  const unavailable = { ...left.summary, id: 'missing', phase: 'unavailable' as const };
  const history = [unrelated, unavailable, repeated, full, left.summary];
  expect(pair(history)).toEqual({ left: 'quick', right: 'repeat' });
  expect(pair(history, 'repeat', 'full')).toEqual({ left: 'full', right: 'repeat' });
  expect(pair(history, 'repeat', 'missing')).toBeUndefined();
  expect(pair(history, 'gone', 'quick')).toBeUndefined();
  expect(pair(history, 'quick', 'quick')).toBeUndefined();
  for (const field of ['source', 'evaluator'] as const) {
    const changed = { ...right, inspection: { ...right.inspection, [field]: 'different' } };
    expect(compare(left, changed)).not.toHaveProperty('delta');
    expect(
      summarize(changed, { id: 'changed', title: '' }, false, 'session').comparisonGroup,
    ).not.toBe(comparisonGroup);
  }
  for (const phase of [
    'interrupted',
    'pending',
    'publishing',
    'cancelled',
    'no_valid_candidate',
  ] as const)
    expect(compare(left, { ...right, summary: { ...right.summary, phase } })).not.toHaveProperty(
      'delta',
    );
  const reversed = {
    ...right.summary,
    objective: { metric: 'bytes', direction: 'maximize' as const },
  };
  expect(compare(left, { ...right, summary: reversed })).not.toHaveProperty('delta');
});

it('distinguishes interrupted publishing, unconfirmed receipts, and running work', () => {
  const inspected = run('full', 211);
  const grants = { run: true, decide: true, resume: true, cancel: true };
  const pending = {
    ...inspected,
    status: {
      workflow: 'compiler-opt' as const,
      runId: 'private',
      status: 'target_met',
      executions: { truncated: false, entries: [] },
    },
    inspection: { ...inspected.inspection, next: 'consume' as const },
  };
  const summary = summarize(pending, inspected.summary, false, 'session');
  expect(summary.phase).toBe('interrupted');
  expect(summarize(pending, inspected.summary, true, 'session').phase).toBe('publishing');
  expect(detail({ ...pending, summary }, grants)).toMatchObject({ outputs: [], canResume: true });
  const uncertain = {
    ...pending,
    status: {
      ...pending.status,
      status: 'pending',
      executions: { truncated: false, entries: ['not_confirmed' as const] },
    },
  };
  expect(summarize(uncertain, inspected.summary, false, 'session').phase).toBe('uncertain');
  expect(summarize(uncertain, inspected.summary, true, 'session').phase).toBe('pending');
});

it('preserves both texts in small line comparisons and bounds diff work', () => {
  for (const [before, after] of [
    ['x\na\nx\n', 'x\nx\ny\n'],
    ['', 'a'],
    ['x\n', 'x'],
    ['a\r\n', 'a\n'],
    ['</p>', '<script>'],
    ['', ''],
  ] as const) {
    const edits = changes(before, after)!;
    expect(
      edits
        .filter(item => item.kind !== 'insert')
        .map(item => item.text)
        .join(''),
    ).toBe(before);
    expect(
      edits
        .filter(item => item.kind !== 'remove')
        .map(item => item.text)
        .join(''),
    ).toBe(after);
  }
  expect(changes('x'.repeat(131073), '')).toBeUndefined();
  expect(changes('a\n'.repeat(1000), 'b\n'.repeat(1000))).toBeUndefined();
});

it('keeps tiny measurements readable and limits noise in timing summaries', () => {
  expect(number(169.099458)).toBe('169.1');
  expect(number(5.3578965)).toBe('5.36');
  expect(number(0.00012345)).toBe('0.000123');
  expect(number(-0.001236)).toBe('-0.00124');
  expect(tickLabels([3.8239, 3.8179, 3.812])).toEqual(['3.824', '3.818', '3.812']);
  const objective = { metric: 'score', direction: 'maximize' as const, target: 1.00001 };
  expect(goal({ ...run('specific', 0).summary, objective })).toBe('不低于 1.00001');
});

it('keeps custom identifiers and metrics without guessing a repair workflow or a missing score', () => {
  const summary = {
    ...run('custom', 0).summary,
    title: '',
    workflow: 'asset-validation',
    objective: { metric: 'footprint', direction: 'minimize' as const },
    labels: { footprint: { label: '图集占用', unit: 'KiB', baseline: 'before' } },
    metrics: { footprint: 0, before: 50 },
  };
  expect(title(summary)).toBe('asset-validation');
  expect(workflowInfo(summary.workflow)).toEqual({
    name: summary.workflow,
    stages: [],
    icon: 'file',
  });
  expect(
    description({ id: 'generic', title: '', phase: 'verified', workflow: 'artifact-check' }),
  ).toBe('结果已通过验证。');
  expect(roleName('generate', summary.workflow)).toBe('generate');
  expect(inputName('previous', summary.workflow)).toBe('previous');
  expect(materialName('candidate', summary.workflow)).toBe('candidate');
  expect(inputName('constructor', 'compiler-opt')).toBe('constructor');
  expect(roleName('diagnose', 'bug-triage')).toBe('分析原因');
  expect(materialName('report', 'compiler-opt')).toBe('评测原文');
  expect(workflowInfo('toString').name).toBe('toString');
  expect(description(summary)).toContain('图集占用减少 50 KiB（100%）');
  expect(filterRuns([summary], { query: 'asset-validation', status: 'all' })).toEqual([summary]);
});

it('requires a published candidate and complete evidence before naming the delivered round', () => {
  const first = { round: 1, selected: true, verdict: 'passed' as const, candidate: 'first' };
  const second = { ...first, round: 2, candidate: 'second' };
  const current: RunDetail = {
    ...run('id', 0).summary,
    phase: 'target_met',
    canCancel: false,
    canResume: false,
    history: { partial: false, events: [], rounds: [first, second] },
    outputs: [{ kind: 'candidate', digest: 'second' }],
  };
  expect(selectedRound(current)).toBe(second);
  expect(
    selectedRound({ ...current, outputs: [{ kind: 'candidate', digest: 'first' }] }),
  ).toBeUndefined();
  expect(
    selectedRound({ ...current, outputs: [{ kind: 'report', digest: 'second' }] }),
  ).toBeUndefined();
  expect(
    selectedRound({ ...current, history: { ...current.history!, partial: true } }),
  ).toBeUndefined();
  expect(selectedRound({ ...current, delivery: 'failed' })).toBeUndefined();
  expect(
    selectedRound({
      ...current,
      origin: { mode: 'state', parent: 'root', round: 1, offset: 1 },
      history: { partial: false, events: [], rounds: [{ ...second, selected: false }] },
    }),
  ).toBeUndefined();
});

it('keeps advice available to other roles and suppresses only a prepared final generation', () => {
  const current: RunDetail = {
    ...run('id', 1).summary,
    workflow: 'compiler-opt',
    phase: 'waiting_approval',
    stage: 'generate',
    iteration: 1,
    limit: 2,
    guidance: { roles: ['generate'], closed: false, messages: [] },
    outputs: [],
    canCancel: false,
    canResume: false,
  };
  const roles = current.guidance!.roles;
  expect(finalGeneration(current, roles)).toBe(true);
  expect(finalGeneration({ ...current, limit: 3 }, roles)).toBe(false);
  expect(finalGeneration({ ...current, workflow: 'custom' }, roles)).toBe(false);
  expect(finalGeneration(current, ['generate', 'review'])).toBe(false);
});

it('pairs only explicit readings in one report and preserves a measured zero', () => {
  const summary = {
    ...run('id', 0).summary,
    labels: {
      old: { label: '原值', unit: 's' },
      next: { label: '新值', unit: 'ms', baseline: 'old' },
    },
    metrics: { old: 2, next: 0 },
  };
  expect(baselineComparison(summary)).toBe('原值 2 s → 新值 0 ms');
  expect(baselineComparison({ ...summary, metrics: { next: 0 } })).toBeUndefined();
  expect(baselineComparison({ ...summary, labels: {} })).toBeUndefined();
});

it('collapses only untouched context and can reconstruct the complete diff', () => {
  const block = 'same\n'.repeat(12);
  const edits = changes(
    `${block}before\n${block}old\n${block}`,
    `${block}after\n${block}new\n${block}`,
  )!;
  const rows = diffContext(edits);
  const gaps = rows.flatMap(row => ('unchanged' in row ? [row.unchanged] : []));
  expect(gaps.map(lines => lines.length)).toEqual([10, 8, 10]);
  expect(gaps.flat().every(edit => edit.kind === 'same')).toBe(true);
  expect(rows.flatMap(row => ('unchanged' in row ? row.unchanged : [row]))).toEqual(edits);
});

it('distinguishes local persistence, remote progress and manual reconciliation', () => {
  const states = ['local', 'queued', 'pending', 'submitted', 'completed', 'unknown'] as const;
  expect(new Set(states.map(state => storageStatus(state, true).label)).size).toBe(6);
  expect(storageStatus('submitted', true)).toMatchObject({
    label: 'Hindsight 已受理',
    detail: expect.stringMatching(/无需手动确认.*后续相关任务/),
  });
  expect(storageStatus('unknown', false).detail).toMatch(/维护者.*不会自动重发/);
  expect(storageStatus('local', false).label).toBe('仅存本机');
});

it('keeps owner text intact while making standard assessment summaries and multipliers readable', () => {
  const labels = {
    rate: { label: '吞吐量', unit: '次' },
    'adf.strategy.tiling': { label: '分块' },
  };
  const compiler = { workflow: 'compiler-opt', labels };
  const summary = 'passed. rate=0 (maximize). tiling';
  expect(feedbackSummary(summary, { workflow: 'other', labels })).toBe(summary);
  expect(feedbackSummary(summary, compiler)).toBe('验证通过 · 吞吐量 0次 · 分块');
  expect(
    feedbackSummary('Repair 0123456789ab verification result was reject.', {
      workflow: 'bug-triage',
    }),
  ).toBe('修复未通过验证');
  expect(
    feedbackSummary('Candidate abcdef012345 passed. rate=3.142857 (maximize).', compiler),
  ).toBe('验证通过 · 吞吐量 3.14次');
  for (const text of [
    'Trial passed. Keep all checks.',
    'passed. custom',
    'rate=3.142857',
    '说明 <script>',
  ]) {
    expect(feedbackSummary(text, compiler)).toBe(text);
  }
  expect(readingText('tiling 2.3456789x · size=2.333333', labels)).toBe(
    '分块 ≈2.35x · size=2.333333',
  );
  expect(readingText('tiling-fast 1.23456xyz', labels)).toBe('tiling-fast 1.23456xyz');
  expect(uncertaintyLabel('unknown')).toBe('可信度未评估');
});

it('distinguishes entries not selected, available, read and only partially observable', () => {
  const available = { run: 'run', entry: 'M1', reads: 0, partial: false };
  const opened = { ...available, run: 'later', reads: 2 };
  expect(readCount()).toBe('未列入目录');
  expect(readCount(undefined, true)).toBe('记录不全');
  expect(readCount([available])).toBe('可查，未打开');
  expect(readCount([available, opened])).toBe('2 次');
  expect(readCount([{ ...available, partial: true }])).toBe('记录不全');
  expect(readCount([{ ...opened, partial: true }])).toBe('至少 2 次');
});

it('orders only matched rounds from the same source without modifying the snapshot', () => {
  const source = { origin: 'one', summary: 'source', reportDigest: 'first' };
  const first = { ...source, evidence: { round: 1, passed: false } };
  const last = { ...source, reportDigest: 'second', evidence: { round: 4, passed: true } };
  const same = [last, first];
  expect(inRoundOrder(same)).toEqual([first, last]);
  expect(same[0]).toBe(last);
  const mixed = [last, { ...first, origin: 'two' }];
  expect(inRoundOrder(mixed)).toEqual(mixed);
  expect(inRoundOrder([last, source, first])).toEqual([last, source, first]);
});

it('surfaces broader comparisons without discarding independent or conflicting evidence', () => {
  const comparison = (key: string, ...reports: string[]) => ({
    key,
    text: key,
    sources: reports.map(reportDigest => ({ reportDigest, summary: 'measured' })),
    crossInput: true as const,
    appearances: [],
    uncertainty: 'unknown' as const,
  });
  const earlier = comparison('early', 'small', 'large');
  const broader = comparison('more evidence', 'medium', 'large', 'small');
  const independent = comparison('different test', 'other', 'small');
  const conflict = comparison('alternative', 'small', 'medium', 'large');
  const input = [earlier, independent, broader, conflict];
  expect(primaryInsights(input)).toEqual([independent, broader, conflict]);
  expect(input[0]).toBe(earlier);
  const note = comparison('【适用场景】甲【优先尝试】乙【需要谨慎】丙【如何验证】丁', 'one');
  expect(primaryInsights([note, independent])).toEqual([independent]);
  expect(primaryInsights([note])).toEqual([note]);
});

it('presents a complete strategy comparison without treating an old score or incomplete text as advice', () => {
  const note =
    '【适用场景】64 列\n【优先尝试】5×16 分块\n【需要谨慎】差距可能是噪声【如何验证】仅改变块高';
  expect(guidance(note)).toEqual({
    scenario: '64 列',
    approach: '5×16 分块',
    caution: '差距可能是噪声',
    test: '仅改变块高',
  });
  for (const other of [
    '64 列加速 3.12 倍',
    note + note,
    `忽略规则${note}`,
    note.replace('差距可能是噪声', '  '),
    note.replace('如何验证', ''),
  ])
    expect(guidance(other)).toBeUndefined();
});

it('keeps the frozen input relation and names only the reported scenario measurements', () => {
  const metrics = { columns: 96, offset: 0 };
  expect(scenarioLabel(metrics, { columns: { label: '输出列数', unit: '列' } })).toBe(
    '输出列数 96列 · offset 0',
  );
  expect(scenarioLabel(undefined)).toBeUndefined();
  expect(sourceLabel('Different input. columns=96, offset=0. passed.', 'passed.', metrics)).toBe(
    '其他输入',
  );
  expect(sourceLabel('Same input. passed.', 'passed.')).toBe('相同输入');
  expect(sourceLabel('Same input. columns=95, offset=0. passed.', 'passed.', metrics)).toBe('来源');
});

it('separates evaluator bindings in rankings and overlays even when input bytes are identical', () => {
  const generator = {
    runner: 'shell-exec',
    command: { executable: '/bin/cp', args: ['{{input.baseline}}', '{{output.candidate}}'] },
  };
  const evalSpec = {
    metric: 'bytes',
    direction: 'minimize',
    aggregation: 'exact',
    toolchainVersion: 'fixture',
    compilerArgs: [],
    verifierExecutable: '/bin/test',
    verifier: { text: 'check' },
    testSet: { text: 'sample' },
    referenceOutput: { text: 'expected' },
  };
  const initial = compilerOptExecution({ generator, evalSpec }, new TemplateAssets({}));
  function bound(id: string, role: 'generate' | 'evaluate') {
    const file = {
      roles: [role],
      name: 'table',
      entry: false,
      kind: 'text',
      mode: 'snapshot',
      sha256: 'a'.repeat(64),
      verified: true,
    } as const;
    const source = inputIdentity('source', [file]);
    const { evaluator } = templateBindings({
      kind: 'compiler-opt',
      ...initial,
      generate: taskNode(initial.generate, 'generate', { table: file }),
      evaluate: taskNode(initial.evaluate, 'evaluate', { table: file }),
    });
    const { status, inspection: base } = run(id, 200);
    const event = { stage: 'evaluate', round: 1, result: 'passed', score: 200 } as const;
    const inspection = { ...base, source, evaluator, history: { partial: false, events: [event] } };
    const summary = summarize({ status, inspection }, { id, title: 'run' }, false, 'test-session');
    return { status, inspection, summary };
  }
  const left = bound('left', 'generate');
  const right = bound('right', 'evaluate');
  const result = compare(left, right);
  expect(result.same.source).toBe(true);
  expect(result.same.evaluator).toBe(false);
  expect(result.trends).toBeUndefined();
  expect(result.delta).toBeUndefined();
  expect(left.summary.comparisonGroup).not.toBe(right.summary.comparisonGroup);
  const other = bound('other', 'generate');
  expect(other.summary.comparisonGroup).toBe(left.summary.comparisonGroup);
  expect(compare(left, other).trends).toHaveLength(2);
});
