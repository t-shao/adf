import type { Dashboard, Preset, RunDetail } from '../contracts.js';
import { analysis } from './analysis.js';
import {
  client,
  developerMode,
  endSession,
  explain,
  RequestError,
  startSession,
} from './client.js';
import { comparePage } from './compare.js';
import { type Operations, runPage } from './detail.js';
import { choosePreset, closeStaleDialog, confirmAction, dismiss, previewFile } from './dialogs.js';
import { button, el, empty, iconButton, link, setFoldOpen } from './elements.js';
import { explore } from './explore.js';
import { decode, downloadName, save } from './files.js';
import { positionHelp } from './help.js';
import { title, tone } from './language.js';
import { learningPage } from './learning.js';
import type { Family } from './lineage.js';
import { type Filter, presetsPage, taskQueue } from './lists.js';
import { currentView, displayName, resultsPage } from './results.js';
import { showChanges } from './rounds.js';
import { fromHere, returnPath } from './routes.js';
import { type GroupChoice, readScreen, type Screen, screenKeys } from './screen.js';
import { captions, shell } from './shell.js';
import { workflowsPage } from './workflows.js';

const root = document.querySelector<HTMLElement>('#app')!;
const message = document.querySelector<HTMLElement>('#message')!;
const token = startSession();
const api = client(token ?? '');
const developerComparison = () =>
  location.hash.startsWith('#/compare') && !returnPath(location.hash);
let developer = developerMode() || developerComparison();
let request: AbortController | undefined;
let timer = 0;
let toastTimer = 0;
let mounted: ReturnType<typeof shell> | undefined;
let keys: ReturnType<typeof screenKeys> | undefined;
let lastRoute = '';
function route() {
  return `${location.hash || '#/'}:${developer}`;
}
let connected = Boolean(token);
// An approval may wait for a long-running node. Other runs remain usable meanwhile.
const sending = new Set<string>();
const positions = new Map<string, ReturnType<typeof readingPosition>>();
const filter: Filter = { query: '', status: 'all' };
let lastSelection: string | undefined;
let choice: GroupChoice | undefined;
const wide = matchMedia('(min-width: 901px)');
const queue = taskQueue(filter);

function note(text: string, error = false) {
  clearTimeout(toastTimer);
  message.hidden = !text;
  message.className = error ? 'error' : '';
  message.replaceChildren(
    text,
    iconButton('关闭提示', 'close', () => note('')),
  );
  if (text && !error)
    toastTimer = window.setTimeout(() => {
      message.hidden = true;
    }, 3600);
}

function forget(text: string) {
  connected = false;
  mounted = undefined;
  keys = undefined;
  root.classList.remove('offline');
  clearTimeout(timer);
  request?.abort();
  dismiss();
  endSession();
  root.replaceChildren(empty('请重新打开工作台', text));
  message.hidden = true;
}

function sessionExpired(error: unknown) {
  if (!(error instanceof RequestError) || error.status !== 403) return false;
  forget(explain(error, 'read'));
  return true;
}

async function file(
  run: RunDetail,
  digest: string,
  name: string,
  preview: boolean,
  report = false,
) {
  const from = location.hash;
  try {
    const content = await api.artifact(run.id, digest);
    const text = await decode(content).catch(() => undefined);
    if (!connected) return;
    const download = () => save(content, downloadName(run, name, text));
    if (!preview) return download();
    if (location.hash !== from || document.querySelector('dialog')) return;
    previewFile(name, text, content.size, download, report ? run : undefined);
  } catch (error) {
    if (!sessionExpired(error)) note(explain(error, 'file'), true);
  }
}

function updateControls() {
  for (const control of root.querySelectorAll<HTMLButtonElement>('button[data-write]')) {
    const kind =
      control.dataset.write === 'start' ? 'start' : `${control.dataset.write}/${lastSelection}`;
    if (sending.has(kind) && !control.disabled) {
      control.dataset.busy = 'true';
      control.disabled = true;
    } else if (!sending.has(kind) && control.dataset.busy) {
      delete control.dataset.busy;
      control.disabled = false;
    }
  }
}

async function submit(
  operation: () => Promise<void> | Promise<{ id: string }>,
  feedback = '',
  kind: 'write' | 'cancel' | 'start' = 'start',
) {
  const key = kind === 'start' ? kind : `${kind}/${lastSelection}`;
  if (sending.has(key) || !connected || root.classList.contains('offline') || lastRoute !== route())
    return '暂时无法提交，请确认工作台已连接且上次操作已经结束。';
  const from = location.hash;
  sending.add(key);
  updateControls();
  note(kind === 'cancel' ? '正在请求停止…' : '正在提交…');
  try {
    const pending = operation();
    void load();
    const value = await pending;
    if (!connected) return;
    if (location.hash !== from) return;
    if (value && 'id' in value) {
      const path = `run/${value.id}`;
      location.hash = `/${/^#\/(run|results)\//.test(from) ? fromHere(path) : path}`;
    } else note(feedback);
  } catch (error) {
    const problem = explain(error, 'write');
    if (!sessionExpired(error) && connected) note(problem, true);
    return problem;
  } finally {
    sending.delete(key);
    updateControls();
    if (connected) void load();
  }
}

function operations(data: Dashboard, run?: RunDetail): Operations {
  return {
    start: (preset?: Preset) => {
      if (sending.has('start')) return;
      const source = preset ? run?.id : undefined;
      choosePreset(data, item => submit(() => api.start(item, source)), preset, Boolean(source));
    },
    explore: round => {
      if (!run || !connected || root.classList.contains('offline')) return;
      explore(
        run,
        round,
        Boolean(data.grants.guidance),
        async draft => {
          try {
            const reply = await api.explore(run.id, draft);
            void load();
            return reply;
          } catch (error) {
            sessionExpired(error);
            throw error;
          }
        },
        () => note('已交给外部提交器。启动后会在这里显示。'),
      );
    },
    suggest: async (role, text, key) => {
      if (!run || !connected || root.classList.contains('offline')) throw new Error('Disconnected');
      try {
        await api.suggest(run.id, text, role, key);
        if (run.id === lastSelection) note('建议已记录，下一次匹配的调用将收到它。');
        void load();
      } catch (error) {
        sessionExpired(error);
        throw error;
      }
    },
    act: choice => {
      if (!run) return;
      const perform = () => {
        if (choice === 'cancel' || choice === 'resume')
          return submit(
            () => api.action(run.id, choice),
            choice === 'cancel' ? '已处理停止请求' : '已继续运行',
            choice === 'cancel' ? 'cancel' : 'write',
          );
        if (run.review)
          return submit(
            () =>
              api.action(run.id, 'decide', { approval: run.review!.approval, decision: choice }),
            choice === 'approve' ? '已确认本次请求' : '已拒绝本次请求',
            'write',
          );
      };
      if (choice === 'approve') void perform();
      else confirmAction(run, choice, perform);
    },
    diff: async (before, after, heading) => {
      if (!run) return;
      const from = route();
      try {
        const contents = await Promise.all(
          [before, after].map(async digest => {
            const blob = await api.artifact(run.id, digest);
            return decode(blob).catch(() => undefined);
          }),
        );
        if (connected && route() === from && !document.querySelector('dialog'))
          showChanges(heading, contents[0], contents[1], () => file(run, after, heading, false));
      } catch (error) {
        if (!sessionExpired(error)) note(explain(error, 'file'), true);
      }
    },
    preview: (output, name) =>
      run && file(run, output.digest, name, true, output.kind === 'report'),
    download: (digest, name) => run && file(run, digest, name, false),
  };
}

function disconnected(error: unknown) {
  const text = explain(error, 'read');
  const retry = button('重新加载', () => load(true), 'button small', 'refresh');
  dismiss();
  if (!mounted || lastRoute !== route()) {
    root.replaceChildren(empty('未能加载工作台', text, retry));
    mounted = undefined;
    return;
  }
  if (root.classList.contains('offline')) return;
  // Keep the last results legible, but never leave stale approval material on screen.
  root.classList.add('offline');
  keys = undefined;
  mounted.body.inert = false;
  mounted.body.querySelector('.review')?.remove();
  const notice = el(
    'div',
    'notice connection',
    el('p', '', text, ' 下面是上次读取的记录。'),
    retry,
  );
  notice.setAttribute('role', 'alert');
  mounted.pageRoot.prepend(notice);
}

function screen(view: Screen, family?: Family) {
  const { data, page, run } = view;
  const ops = operations(data, run);
  switch (page) {
    case 'learning':
      return learningPage(
        data,
        view.learning!,
        change =>
          submit(
            () => api.feedback(change),
            change.action === 'correct'
              ? '已保存纠正，后续运行可用。'
              : '已撤回，后续任务不再使用这条记录。',
            'write',
          ),
        {
          details: api.change,
          validate: (scope, id) =>
            submit(() => api.validate(scope, id), '独立验证完成，请查看结论。', 'write'),
          decide: approval => submit(() => api.decide(approval), '已更新版本记录。', 'write'),
        },
        developer,
      );
    case 'results':
      return resultsPage(data, api.saveView, view.tree);
    case 'performance': {
      const active = currentView(data);
      return analysis(active, data.runs, view.report, pair => {
        choice = pair ? { view: active, pair } : undefined;
        void load();
      });
    }
    case 'workflows':
      return workflowsPage(data, view.workflows ?? [], view.preview);
    case 'firstRun':
    case 'presets':
      return presetsPage(data, ops.start, page === 'firstRun');
    case 'compare':
      return comparePage(data, view.comparison, view.back);
    case 'run':
      return run
        ? runPage(run, data, developer, ops, view.diagnosis, view.fromResults, family)
        : empty('未找到这次运行', '它可能已被移出工作区。', link('', 'button', '返回任务列表'));
    default:
      return queue.panel;
  }
}

function switchMode(value: boolean) {
  if (developer === value) return;
  rememberPosition();
  developer = value;
  developerMode(value);
  if (!value && developerComparison()) {
    const [, id] = location.hash.slice(2).split('/');
    location.hash = id ? `/run/${id}` : '/';
  } else void load();
}

function mount({ data, page, fromResults, back, run, focusRound }: Screen) {
  const viewRound = focusRound ? `/round/${focusRound}` : '';
  const frame = shell(
    data,
    page,
    developer,
    switchMode,
    () => load(true),
    fromResults,
    back,
    fromResults && run ? `run/${run.id}${viewRound}` : undefined,
  );
  const { top, workspace, pageRoot } = frame;
  if (page === 'results' || page === 'learning') pageRoot.classList.add('results-content');
  if (page === 'run' && !data.single && !fromResults) {
    workspace.classList.add('split');
    workspace.prepend(queue.panel);
  } else if (page === 'overview') {
    pageRoot.classList.add('queue-only');
    pageRoot.append(queue.panel);
  }
  root.replaceChildren(top, workspace);
  return frame;
}

function render(view: Screen) {
  const { page, data, run, canonical } = view;
  if (canonical && location.hash !== canonical) history.replaceState(history.state, '', canonical);
  const same = route() === lastRoute;
  if (run) {
    lastSelection = run.id;
    const identity = displayName(data, run, false);
    if (identity) run.title = identity;
  }
  if (!same) dismiss();
  else if (closeStaleDialog(data, run)) note('任务或权限已更新，请重新核对。');
  const next = screenKeys(view, developer, currentView(data));
  const offline = root.classList.contains('offline');
  const remount = !mounted || next.frame !== keys?.frame;
  const updateQueue = remount || next.rows !== keys?.rows;
  const updateDetail = remount || !same || next.content !== keys?.content;
  if (!updateQueue && !updateDetail && !mounted?.body.inert) return;
  const focused = document.activeElement;
  const focus = same && focused instanceof Element ? focused.id : '';
  const selection =
    focus && focused instanceof HTMLInputElement && focused.type === 'search'
      ? ([focused.selectionStart, focused.selectionEnd] as const)
      : undefined;
  const position = same ? readingPosition() : positions.get(route());
  if (!mounted || remount) mounted = mount(view);
  const { pageRoot, body } = mounted;
  body.inert = false;
  if (
    updateQueue &&
    (page === 'overview' || (page === 'run' && !view.fromResults && !data.single))
  ) {
    const rows = data.runs.map(item => {
      const identity = displayName(data, item);
      return identity ? { ...item, title: identity } : item;
    });
    queue.update(data, operations(data).start, {
      id: run?.id,
      view: currentView(data),
      named: rows,
      fromGraph: view.back?.endsWith('relations'),
    });
    if (!same && wide.matches) queue.revealSelection();
  }
  // Leave a view draft intact while only the underlying run summaries change.
  const drafting = same && !remount && page === 'results' && body.querySelector('.view-editor');
  if (updateDetail && page !== 'overview' && !drafting) {
    body.replaceChildren(screen(view, next.family));
    for (const [id, expanded] of position?.open ?? []) {
      const item = document.getElementById(id);
      if (
        item instanceof HTMLDetailsElement &&
        (expanded || !item.querySelector('[aria-pressed=true]'))
      )
        setFoldOpen(item, expanded);
    }
  }
  document.title = `${run ? title(run) : captions[page]} · ADF 工作台`;
  if (offline) {
    root.classList.remove('offline');
    pageRoot.querySelector('.connection')?.remove();
    note('已恢复连接');
  }
  if (focus && !focused?.isConnected) {
    const control = document.getElementById(focus);
    control?.focus({ preventScroll: true });
    if (selection && control instanceof HTMLInputElement) control.setSelectionRange(...selection);
  }
  updateControls();
  if (updateDetail) {
    const table = body.querySelector('.table-viewport');
    if (table) table.scrollLeft = position?.left ?? 0;
    window.scrollTo(0, position?.top ?? 0);
  }
  if (!same) {
    const link =
      position?.href &&
      pageRoot.querySelector<HTMLElement>(`a[href="${CSS.escape(position.href)}"]`);
    (link || pageRoot).focus({ preventScroll: true });
  }
  if (!same && !position && (view.focusRound || view.focusEntry)) {
    const evidence = document.getElementById(
      view.focusEntry ? `entry-${view.focusEntry}` : `evidence-${view.focusRound}`,
    );
    if (evidence instanceof HTMLDetailsElement) {
      const parent = evidence.parentElement?.closest('details');
      if (parent) parent.open = true;
      const summary = evidence.querySelector('summary');
      if (view.focusRound && summary && !evidence.open) summary.click();
      else evidence.open = true;
      summary?.focus({ preventScroll: true });
      const bounds = evidence.getBoundingClientRect();
      const top = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
      if (bounds.top < top || bounds.bottom > window.innerHeight - 16) {
        const coversScreen = bounds.height > window.innerHeight * 0.65;
        evidence.scrollIntoView({ block: coversScreen ? 'start' : 'center' });
      }
    }
  }
  if (!drafting) keys = next;
  lastRoute = route();
}

// Keep only UI coordinates and stable identifiers. Never cache a review or its actions.
function readingPosition() {
  const anchor = document.activeElement?.closest('main a:not(.back-list)');
  return {
    top: window.scrollY,
    left: root.querySelector('.table-viewport')?.scrollLeft,
    href: anchor?.getAttribute('href'),
    open: Array.from(
      root.querySelectorAll('main details[id]:not(.family)'),
      node => [node.id, node.hasAttribute('open')] as const,
    ),
  };
}

function rememberPosition() {
  if (!lastRoute || mounted?.body.inert) return;
  positions.delete(lastRoute);
  positions.set(lastRoute, readingPosition());
  if (positions.size > 32) positions.delete(positions.keys().next().value!);
}

async function load(manual = false) {
  if (!connected) return;
  clearTimeout(timer);
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  const refresh = document.querySelector('#refresh');
  if (manual) refresh?.classList.add('refreshing');
  let delay = 6000;
  try {
    const hash = location.hash;
    const view = await readScreen(api, signal, {
      hash,
      wide: wide.matches,
      filter,
      lastSelection,
      choice,
    });
    if (signal.aborted || hash !== location.hash) return;
    const reconnecting = root.classList.contains('offline');
    render(view);
    if (manual && !reconnecting && !sending.size) note('已刷新任务状态');
    if (sending.size || view.data.runs.some(run => tone(run) === 'live')) delay = 1350;
  } catch (error) {
    if (signal.aborted || sessionExpired(error)) return;
    disconnected(error);
    delay = 10000;
  } finally {
    if (!signal.aborted) refresh?.classList.remove('refreshing');
    if (!signal.aborted && !document.hidden) timer = window.setTimeout(() => load(), delay);
  }
}

function navigate() {
  if (developerComparison()) developer = true;
  if (!message.hidden) note('');
  if (location.hash === '#/') mounted?.showList();
  rememberPosition();
  dismiss();
  if (mounted && lastRoute !== route()) mounted.body.inert = true;
  void load();
}

window.addEventListener('hashchange', event => {
  // Reopening a fresh terminal link in this tab can be a fragment-only navigation.
  if (new URLSearchParams(location.hash.slice(1)).has('token')) location.reload();
  else if (connected) {
    // Only use browser Back when the immediately preceding entry is the exact
    // internal destination. Direct links and restored tabs keep a working href.
    const previous = new URL(event.oldURL).hash;
    if (!history.state && previous.startsWith('#/')) history.replaceState({ previous }, '');
    navigate();
  }
});

if (!token) forget('请使用本机终端显示的完整链接打开工作台。');
else {
  history.scrollRestoration = 'manual';
  if (!history.state) history.replaceState({ previous: '' }, '');
  document.querySelector('.skip')?.addEventListener('click', event => {
    event.preventDefault();
    document.getElementById('content')?.focus();
  });
  wide.addEventListener('change', () => load());
  window.addEventListener('resize', positionHelp);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else void load();
  });
  void load();
}
