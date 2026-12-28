import { expect, it, vi } from 'vitest';
import { baseView } from '../src/analysis/model.js';
import type { Dashboard, RunDetail, RunSummary } from '../src/web/contracts.js';
import { client, RequestError, startSession } from '../src/web/ui/client.js';
import { overview } from '../src/web/ui/orientation.js';
import { displayName } from '../src/web/ui/results.js';
import { readScreen, screenKeys } from '../src/web/ui/screen.js';

const completed: RunSummary = { id: 'first', title: '已交付', phase: 'verified', iteration: 1 };
const waiting: RunSummary = {
  id: 'second',
  title: '待处理',
  phase: 'waiting_approval',
  activity: '审核',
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
    review: {
      approval: 'request',
      request: { title: '审核', detail: '核对附件' },
      artifact: 'digest',
    },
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

it('previews a preset on an empty read-only workbench without loading or submitting a run', async () => {
  const api = reader();
  const revision = 'a'.repeat(64);
  api.data.access = 'read';
  api.data.runs = [];
  api.data.presets = [
    { name: 'check', title: '示例', description: '', workflow: 'compiler-opt', revision },
  ];
  const definition = { nodes: ['__start__', '__end__'], edges: [] };
  const workflows = vi.fn(async () => [
    { id: 'bug-triage', definition },
    { id: 'compiler-opt', definition },
  ]);
  const open = (value: string) =>
    readScreen({ ...api, workflows }, signal, { ...target, hash: `#/workflows/${value}` });
  const preset = await open(revision);
  expect(preset).toMatchObject({ page: 'workflows', preview: revision });
  const builtin = await open('compiler-opt');
  expect(builtin.preview).toBe('compiler-opt');
  expect(screenKeys(preset, false).content).not.toBe(screenKeys(builtin, false).content);
  expect((await open('missing')).canonical).toBe('#/workflows/bug-triage');
  expect(api.read).not.toHaveBeenCalled();
  expect(api.artifact).not.toHaveBeenCalled();
  expect(api.compare).not.toHaveBeenCalled();
});

it('updates daily comparison and return links when changing runs and reversing pairs', async () => {
  const api = reader();
  api.data.runs = api.data.runs.map(run => ({ ...run, workflow: 'bug-triage' }));
  const read = async (id: string) => ({ ...api.run, id, workflow: 'bug-triage' });
  const frame = async (path: string) =>
    screenKeys(await readScreen({ ...api, read }, signal, { ...target, hash: `#/${path}` }), false)
      .frame;
  expect(await frame('run/first')).not.toBe(await frame('run/second'));
  expect(await frame('compare/first/second')).not.toBe(await frame('compare/second/first'));
});

it('consumes decision acknowledgements without resubmitting when a write fails', async () => {
  const success = Response.json({ id: 'current' });
  const conflict = Response.json({ error: 'stale' }, { status: 409 });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce(conflict);
  try {
    const tab = client('owner-token');
    const choice = { approval: 'checked', decision: 'approve' } as const;
    await tab.action('current', 'decide', choice);
    expect(success.bodyUsed).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(tab.action('current', 'decide', choice)).rejects.toMatchObject({ status: 409 });
    expect(conflict.bodyUsed).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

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
  expect(work.artifact).toStrictEqual({ ready: true, text: '诊断原文' });
  expect(api.artifact).toHaveBeenCalledWith('second', 'digest', signal);
  api.data.single = true;
  api.data.runs = [{ ...waiting, id: 'current' }];
  const single = await readScreen(api, signal, { ...target, hash: '#/presets' });
  expect(single.page).toBe('run');
  expect(single.canonical).toBeUndefined();
  expect(api.read).toHaveBeenLastCalledWith('current', true, signal);
});

it('opens the requested evidence only for a round published by this run', async () => {
  const api = reader();
  api.run.history = {
    events: [],
    partial: false,
    rounds: [{ round: 2, candidate: 'code', selected: true, verdict: 'passed' }],
  };
  const hash = '#/run/second/round/2';
  const linked = await readScreen(api, signal, { ...target, hash });
  expect(linked.canonical).toBe(hash);
  expect(linked.focusRound).toBe(2);
  const missing = await readScreen(api, signal, { ...target, hash: '#/run/second/round/7' });
  expect(missing.canonical).toBe('#/run/second');
  expect(missing.focusRound).toBeUndefined();
});

it('only preserves an internal learning return path for authorized source links', async () => {
  const api = reader();
  const back = `learning/${'b'.repeat(64)}/${'a'.repeat(24)}/0/M2`;
  const hash = `#/results/second?back=${back}`;
  const read = (hash: string) => readScreen(api, signal, { ...target, hash });
  expect((await read(hash)).back).toBeUndefined();
  api.data.grants = { ...api.data.grants, memory: true };
  expect(await read(hash)).toMatchObject({
    canonical: hash,
    back,
    fromResults: true,
  });
  expect((await read('#/results/second?back=other')).back).toBeUndefined();
  expect((await read('#/results/second?back=learning/../run')).back).toBeUndefined();
});

it('keeps daily comparisons and round links anchored to the originating relationship view', async () => {
  const api = reader();
  const read = (hash: string) => readScreen(api, signal, { ...target, hash });
  const graph = await read('#/relations');
  expect(graph).toMatchObject({ page: 'results', tree: true, canonical: '#/relations' });
  expect(api.read).not.toHaveBeenCalled();
  expect(screenKeys(graph, false).frame).not.toEqual(
    screenKeys(await read('#/results'), false).frame,
  );
  const back = 'compare/second/first?back=relations';
  expect(await read(`#/${back}`)).toMatchObject({
    page: 'compare',
    back: 'relations',
    canonical: `#/${back}`,
  });
  const address = `#/run/second?back=${back}`;
  expect(await read(address)).toMatchObject({ page: 'run', back, canonical: address });
  for (const suffix of ['https://example.org', 'run/../first', 'learning/all', 'run/a#token=bad']) {
    expect((await read(`${address}?back=${suffix}`)).back).toBeUndefined();
  }
  api.data.single = true;
  expect((await read('#/relations')).page).toBe('run');
});

it('preserves the selected analysis pair within one view and keeps authorization errors visible', async () => {
  const report = {
    version: 'adf.analysis/v1' as const,
    groups: [],
    ignoredFilters: [],
    tasks: 0,
    unidentified: 0,
  };
  const api = { ...reader(), analyze: vi.fn(async () => report) };
  const location = {
    ...target,
    hash: '#/performance?back=relations',
    choice: { view: baseView, pair: ['B', 'A'] },
  };
  const page = await readScreen(api, signal, location);
  expect(page).toMatchObject({
    page: 'performance',
    canonical: location.hash,
    back: 'relations',
    report,
  });
  expect(api.analyze).toHaveBeenCalledWith(baseView, ['B', 'A'], signal);
  const other = { ...baseView, groupBy: ['metadata.task'] };
  api.data.views = [{ id: 'main', view: other, personal: false }];
  await readScreen(api, signal, location);
  expect(api.analyze).toHaveBeenLastCalledWith(other, undefined, signal);
  api.analyze
    .mockRejectedValueOnce(new RequestError(400))
    .mockRejectedValueOnce(new RequestError(403));
  expect((await readScreen(api, signal, location)).report).toBeUndefined();
  await expect(readScreen(api, signal, location)).rejects.toMatchObject({ status: 403 });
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
    expect(view.artifact?.ready).toBe(false);
    expect(view.artifact?.text).toContain(message);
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

it('distinguishes a focused result from the run queue and rechecks grants on a deep link', async () => {
  const api = reader();
  api.run.explore = { modes: ['artifact'], maxRounds: 2 };
  api.run.history = {
    partial: false,
    events: [],
    rounds: [{ round: 1, verdict: 'passed', selected: true, candidate: 'code' }],
  };
  const hash = '#/results/second/round/1';
  const focused = await readScreen(api, signal, { ...target, hash });
  expect(focused).toMatchObject({ canonical: hash, page: 'run', fromResults: true, focusRound: 1 });
  expect(focused.run?.explore).toBeUndefined();
  const queue = await readScreen(api, signal, { ...target, hash: '#/run/second' });
  expect(screenKeys(focused, false).frame).not.toEqual(screenKeys(queue, false).frame);
  api.data.access = 'busy';
  api.data.grants = { ...api.data.grants, explore: true };
  const busy = await readScreen(api, signal, { ...target, hash });
  expect(busy.run?.review).toBeUndefined();
  expect(busy.run?.explore).toBeUndefined();
  api.data.runs = [];
  expect((await readScreen(api, signal, { ...target, hash: '#/results' })).page).toBe('firstRun');
});

it('prioritizes a permitted request, then active work and the latest delivery within the view', () => {
  const { data } = reader();
  const running = { ...completed, id: 'live', phase: 'pending' as const };
  const interrupted = { ...completed, id: 'paused', phase: 'uncertain' as const };
  data.runs = [interrupted, completed, running, waiting];
  const focus = overview(data, baseView).focus;
  expect(focus).toMatchObject({ run: waiting, outside: false, action: '查看请求' });
  const view = { ...baseView, filters: { phase: 'verified' } };
  expect(overview(data, view).focus).toMatchObject({ run: waiting, outside: true });
  data.access = 'read';
  data.runs = [waiting];
  expect(overview(data, baseView).focus?.action).toBe('查看详情');
  data.runs = [completed, running];
  expect(overview(data, baseView).focus?.run).toBe(running);
  expect(overview(data, view).focus?.run).toBe(completed);
  data.runs = [
    { ...running, phase: 'starting' },
    { ...waiting, missingState: true },
  ];
  expect(overview(data, baseView)).toMatchObject({ focus: undefined, total: 0 });
});

it('uses task progress only with complete group identities, including zero-valued metadata', () => {
  const { data } = reader();
  const view = { ...baseView, groupBy: ['metadata.key'] };
  data.runs = [
    { ...completed, metadata: { key: 0 } },
    { ...waiting, metadata: { key: 0 } },
  ];
  expect(overview(data, view)).toMatchObject({
    total: 1,
    delivered: 1,
    grouped: true,
    summary: { runs: 2, attention: 1 },
  });
  data.runs.push({ ...completed, id: 'ungrouped' });
  expect(overview(data, view)).toMatchObject({ total: 3, delivered: 2, grouped: false });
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

it('opens only whitelisted dashboard views and strips the credential before the first screen', async () => {
  const replaceState = vi.fn();
  const setItem = vi.fn();
  vi.stubGlobal('window', { sessionStorage: { setItem } });
  vi.stubGlobal('history', { replaceState });
  try {
    for (const [page, expected] of [
      ['learning', '/#/learning'],
      ['relations', '/#/relations'],
      ['run/h12345678901234567890123', '/#/run/h12345678901234567890123'],
      [
        'compare/aaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbb',
        '/#/compare/aaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbb',
      ],
      ['compare/a/b', '/'],
      ['run/h12345678901234567890123/decide', '/'],
      ['', '/'],
      ['/results/other', '/'],
      ['//fake.invalid', '/'],
    ]) {
      vi.stubGlobal('location', { pathname: '/', hash: `#token=example&page=${page}` });
      expect(startSession()).toBe('example');
      expect(replaceState).toHaveBeenLastCalledWith(null, '', expected);
      expect(setItem).toHaveBeenLastCalledWith('adfInspectorToken', 'example');
    }
    const api = { ...reader(), learning: vi.fn() };
    const refused = await readScreen(api, signal, { ...target, hash: '#/learning' });
    expect(refused.page).not.toBe('learning');
    expect(api.learning).not.toHaveBeenCalled();
    api.data.grants = { ...api.data.grants, memory: true };
    const id = 'b'.repeat(64);
    api.learning.mockResolvedValue({ scope: { id } });
    for (const hash of ['#/learning', `#/learning/${id}`, `#/learning/${id}/all/0`]) {
      expect(await readScreen(api, signal, { ...target, hash })).toMatchObject({
        page: 'learning',
        canonical: `#/learning/${id}/all`,
      });
    }
    expect(
      (await readScreen(api, signal, { ...target, hash: `#/learning/${id}/all/25` })).canonical,
    ).toBe(`#/learning/${id}/all/25`);
  } finally {
    vi.unstubAllGlobals();
  }
});
