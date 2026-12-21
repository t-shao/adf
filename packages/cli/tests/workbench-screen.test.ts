import { expect, it, vi } from 'vitest';
import type { Dashboard, RunDetail, RunSummary } from '../src/web/contracts.js';
import { RequestError } from '../src/web/ui/client.js';
import { displayName } from '../src/web/ui/results.js';
import { readScreen, screenKeys } from '../src/web/ui/screen.js';

const completed: RunSummary = { id: 'first', title: '已交付', phase: 'verified', iteration: 1 };
const waiting: RunSummary = {
  id: 'second',
  title: '待处理',
  phase: 'waiting_approval',
  stage: 'review',
};
const target = { hash: '#/', wide: true, filter: { status: 'all', query: '' } };
const signal = new AbortController().signal;
function reader() {
  const data: Dashboard = {
    single: false,
    access: 'write',
    grants: { run: true, cancel: true, decide: true, resume: true },
    presets: [],
    runs: [completed, waiting],
  };
  const run: RunDetail = {
    ...waiting,
    outputs: [],
    review: { approval: 'request', diagnosis: 'digest' },
    canCancel: true,
    canResume: false,
  };
  return {
    data,
    run,
    dashboard: async () => data,
    read: vi.fn(async () => run),
    artifact: vi.fn(async () => new Blob(['诊断原文'])),
    compare: vi.fn(async () => ({
      left: completed,
      right: waiting,
      same: { source: false, evaluator: false, definition: false, memory: null, releases: null },
    })),
  };
}

it('opens the queue on mobile and resolves the desktop priority task without following missing links', async () => {
  const api = reader();
  api.data.runs = [];
  expect((await readScreen(api, signal, target)).page).toBe('firstRun');
  api.data.runs = [completed, waiting];
  const mobile = await readScreen(api, signal, { ...target, wide: false });
  expect(mobile.page).toBe('overview');
  const missing = await readScreen(api, signal, { ...target, hash: '#/run/removed' });
  expect(missing.page).toBe('run');
  expect(missing.run).toBeUndefined();
  expect(api.read).not.toHaveBeenCalled();
  const work = await readScreen(api, signal, target);
  expect(work.canonical).toBe('#/run/second');
  expect(work.diagnosis).toStrictEqual({ ready: true, text: '诊断原文' });
  expect(api.artifact).toHaveBeenCalledWith('second', 'digest', signal);
  api.data.single = true;
  api.data.runs = [{ ...waiting, id: 'current' }];
  const single = await readScreen(api, signal, { ...target, hash: '#/presets' });
  expect(single.page).toBe('run');
  expect(single.canonical).toBeUndefined();
  expect(api.read).toHaveBeenLastCalledWith('current', true, signal);
});

it('keeps comparison choices pinned, including when a selected run disappears', async () => {
  const api = reader();
  const hash = '#/compare/second/first';
  expect((await readScreen(api, signal, { ...target, hash })).canonical).toBe(hash);
  expect(api.compare).toHaveBeenCalledWith('first', 'second', signal);
  api.data.runs = [waiting, { ...completed, id: 'different' }];
  expect((await readScreen(api, signal, { ...target, hash })).comparison).toBeUndefined();
  expect(api.compare).toHaveBeenCalledTimes(1);
});

it('reconciles queue and detail without retaining approval text or replacing an unrelated review', async () => {
  const api = reader();
  api.data.runs = [completed, { ...waiting, phase: 'pending' }];
  const first = await readScreen(api, signal, { ...target, hash: '#/run/second' });
  expect(first.data.runs[1]).toStrictEqual(waiting);
  const before = screenKeys(first, false);
  expect(before.rows).not.toContain('digest');
  api.data.runs = [{ ...completed, updated: '2026-10-03T08:45:00Z' }, waiting];
  const next = screenKeys(await readScreen(api, signal, target), false);
  expect(next.rows).not.toBe(before.rows);
  expect(next.content).toBe(before.content);
  api.data.access = 'busy';
  api.artifact.mockClear();
  const locked = await readScreen(api, signal, target);
  expect(locked.run?.review).toBeUndefined();
  expect(locked.run?.canCancel).toBe(false);
  expect(api.artifact).not.toHaveBeenCalled();
  expect(screenKeys(locked, false).frame).not.toBe(before.frame);
});

it('never approves empty, unreadable or missing diagnoses and lets a session failure clear the page', async () => {
  const api = reader();
  api.artifact
    .mockResolvedValueOnce(new Blob(['  ']))
    .mockResolvedValueOnce(new Blob([new Uint8Array([255])]))
    .mockRejectedValueOnce(new RequestError(404))
    .mockRejectedValueOnce(new RequestError(403));
  for (const message of ['为空', '无法预览', '不可用']) {
    const view = await readScreen(api, signal, target);
    expect(view.diagnosis?.ready).toBe(false);
    expect(view.diagnosis?.text).toContain(message);
  }
  await expect(readScreen(api, signal, target)).rejects.toMatchObject({ status: 403 });
});

it('opens results without fetching history or an approval and keeps the queue available', async () => {
  const api = reader();
  api.data.runs = [{ ...completed, metadata: { project: 0 } }, waiting];
  expect((await readScreen(api, signal, target)).page).toBe('results');
  expect(api.read).not.toHaveBeenCalled();
  expect(api.artifact).not.toHaveBeenCalled();
  expect((await readScreen(api, signal, { ...target, hash: '#/overview' })).page).toBe('run');
});

it('chooses a matching shared identity across views and refreshes only a related branch', async () => {
  const api = reader();
  const base = { version: 'adf.view/v1' as const, title: 'main', columns: ['outcome'] };
  api.data.views = [
    {
      id: 'a',
      personal: false,
      view: { ...base, groupBy: ['metadata.tenant'], filters: { profile: 'code' } },
    },
    { id: 'b', personal: true, view: { ...base, groupBy: ['metadata.tenant'] } },
    { id: 'c', personal: false, view: { ...base, groupBy: ['metadata.issue'] } },
  ];
  expect(
    displayName(api.data, {
      ...waiting,
      profile: 'repair',
      metadata: { tenant: 'team', issue: 'ID-42' },
    }),
  ).toBe('ID-42');
  const page = await readScreen(api, signal, { ...target, hash: '#/run/second' });
  const before = screenKeys(page, false);
  page.data.runs.push({ ...completed, id: 'unrelated' });
  expect(screenKeys(page, false).content).toBe(before.content);
  page.data.runs.push({
    ...completed,
    id: 'branch',
    origin: { parent: waiting.id, mode: 'artifact', round: 1, offset: 0 },
  });
  expect(screenKeys(page, false).content).not.toBe(before.content);
});
