import type { StateSnapshot } from '@langchain/langgraph';
import { expect, it } from 'vitest';
import type { Experience, RunDetail, StepEvidence } from '../src/web/contracts.js';
import { compare, detail, summarize, type ViewedRun } from '../src/web/projection.js';
import { rounds, tickIndexes } from '../src/web/ui/chart.js';
import { insights, pair } from '../src/web/ui/compare.js';
import { stepState } from '../src/web/ui/detail.js';
import { decode, downloadName, tableData } from '../src/web/ui/files.js';
import {
  description,
  phaseName,
  roundLabel,
  title,
  tone,
  workflowInfo,
} from '../src/web/ui/language.js';
import { filterRuns, preferred } from '../src/web/ui/lists.js';
import { activitySummary } from '../src/web/ui/records.js';
import { changes } from '../src/web/ui/rounds.js';
import { explanation, groups, initialStep, interval } from '../src/web/ui/timeline.js';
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
  expect(activitySummary({ partial: false, roles: [activity] })).toBe('读取 1 次 · 反馈 2 条');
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
  expect(workflowInfo('toString').name).toBe('toString');
  expect(description(summary)).toContain('图集占用减少 50 KiB（100%）');
  expect(filterRuns([summary], { query: 'asset-validation', status: 'all' })).toEqual([summary]);
});
