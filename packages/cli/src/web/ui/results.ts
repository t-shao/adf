import {
  baseView,
  field,
  group,
  inView,
  outcome,
  query,
  type SavedView,
  type Scalar,
  type View,
} from '../../analysis/model.js';
import type { Dashboard, RunSummary } from '../contracts.js';
import { badge, button, el, empty, icon, link, svg } from './elements.js';
import { measure, number, phaseName, time, title, workflowInfo } from './language.js';
import { families, numberedRun, relationLabel, sourceOf } from './lineage.js';
import { overview, progressOverview } from './orientation.js';
import { fromHere } from './routes.js';
import { layoutSwitch, treeHelp, treeList } from './tree.js';
import { editor, label, select } from './view-editor.js';

const perPage = 40;
let chosen: string | undefined;
let custom: View | undefined;
let status = '';
let search = '';
let offset = 0;
const expanded = new Set<string>();
const opened = new Map<string, boolean>();
const filteredGroups = new Map<string, boolean>();
let branches = false;

export function currentView(data: Dashboard) {
  return current(data).view;
}

function current(data: Dashboard) {
  const views = data.views ?? [];
  const initial = views.find(saved => !saved.personal);
  const id = chosen ?? initial?.id ?? 'all';
  const definition = views.find(item => item.id === id)?.view;
  return { id: definition ? id : 'all', view: custom ?? definition ?? baseView };
}

/** Other workflows keep their own shared names when the active view excludes them. */
export function displayName(data: Dashboard, run: RunSummary, withOrigin = true) {
  function name(view: View) {
    if (!inView(run, view)) return;
    const parts = group(run, view.groupBy);
    if (!parts) return;
    const variant = view.compareBy ? field(run, view.compareBy) : null;
    const label = parts.map(String).join(' / ') + (variant === null ? '' : ` · ${variant}`);
    const relation = withOrigin && relationLabel(run);
    return relation ? `${label} · ${relation}` : label;
  }
  const active = current(data).view;
  const primary = name(active);
  if (primary) return primary;
  for (const saved of data.views ?? []) {
    if (saved.personal || saved.view === active) continue;
    const fallback = name(saved.view);
    if (fallback) return fallback;
  }
  const relation = withOrigin && relationLabel(run);
  if (relation) return `${title(run)} · ${relation}`;
}

function value(run: RunSummary, key: string) {
  const item = field(run, key);
  if (key === 'outcome')
    return outcome(run) === 'delivered'
      ? el('span', 'status good', el('span', 'dot'), '已交付')
      : badge(run);
  if (key === 'phase') return phaseName(run);
  if (item === null) return el('span', 'muted', '—');
  if (key === 'score') return measure(run);
  if (key === 'workflow' && run.workflow) return workflowInfo(run.workflow).name;
  if (key === 'updated' || key === 'registered') return time(String(item));
  if (key === 'strategySource') return item === 'agent' ? '助手自述' : '流程记录';
  if (key === 'revision') return String(item).slice(0, 10);
  if (typeof item === 'number') {
    const unit = key.startsWith('metrics.') ? run.labels?.[key.slice(8)]?.unit : undefined;
    return `${number(item)}${unit ? (unit === '%' ? '%' : ` ${unit}`) : ''}`;
  }
  if (typeof item === 'boolean') return item ? '是' : '否';
  return item;
}

function plot(runs: RunSummary[], chart: View['chart']) {
  if (!chart) return;
  const points = runs.map(run => field(run, chart.metric)).filter(item => typeof item === 'number');
  if (!points.length) return;
  const low = Math.min(0, ...points);
  const percent =
    chart.metric.startsWith('metrics.') &&
    runs.some(run => run.labels?.[chart.metric.slice(8)]?.unit === '%');
  const high = Math.max(percent ? 100 : 0, ...points);
  const x = (point: number) => 4 + (92 * (point - low)) / (high - low || 1);
  return (point: Scalar | null) => {
    if (typeof point !== 'number') return;
    const graph = svg('svg', {
      viewBox: '0 0 100 16',
      class: 'result-scale',
      'aria-hidden': 'true',
    });
    graph.append(svg('path', { d: 'M4 8H96', stroke: 'var(--line)', 'stroke-width': 2 }));
    if (chart.type === 'bar')
      graph.append(
        svg('rect', {
          x: Math.min(x(0), x(point)),
          y: 5,
          width: Math.abs(x(point) - x(0)),
          height: 6,
          rx: 2,
          fill: 'currentColor',
        }),
      );
    else graph.append(svg('circle', { cx: x(point), cy: 8, r: 3.6, fill: 'currentColor' }));
    return graph;
  };
}

function table(
  dashboard: Dashboard,
  data: RunSummary[],
  view: View,
  sort: (field: string) => void,
): HTMLDivElement {
  const page = query(data, view, offset, perPage, expanded);
  if (!page.rows.length && offset > 0) {
    offset = 0;
    return table(dashboard, data, view, sort);
  }
  const rows = new Map(data.map(run => [run.id, run]));
  const keys = [...new Set([...view.columns, ...(view.chart ? [view.chart.metric] : [])])];
  const scale = plot(data, view.chart);
  const headers = new Map(keys.map(key => [key, label(key, data)]));
  const header = el('tr', '', el('th', '', '任务'));
  for (const [key, name] of headers) {
    const active = view.sort?.field === key;
    const action = button(name, () => sort(key), 'sort-column');
    action.id = `sort-${header.children.length}`;
    action.title = `按${name}排序`;
    if (active) action.append(icon('down', 14));
    const cell = el('th', '', action);
    if (active)
      cell.setAttribute('aria-sort', view.sort?.direction === 'desc' ? 'descending' : 'ascending');
    header.append(cell);
  }
  header.append(el('th', 'row-link'));
  const body = el('tbody');
  const pageIds = new Set(page.rows.map(item => item.id));
  for (const item of page.rows) {
    const run = rows.get(item.id)!;
    const identity = item.group?.join(' / ') ?? displayName(dashboard, run, false) ?? title(run);
    const context = item.group
      ? (item.variant ?? (item.group.length === 1 ? title(run) : ''))
      : time(run.registered ?? run.updated);
    const peer = item.bestId && pageIds.has(item.bestId);
    const variant = String(context) && String(context) !== identity ? String(context) : '';
    const relation = relationLabel(run);
    const primary = peer ? variant || relation || '独立运行' : identity;
    const target = link(`results/${run.id}`, 'result-name', el('strong', '', primary));
    target.id = `result-${run.id}`;
    const meta = el('div', 'result-context');
    if (peer) {
      const when = time(run.registered ?? run.updated, 'full');
      target.setAttribute('aria-label', `${identity} · ${primary} · ${when}`);
      meta.append(el('small', '', when));
    } else if (variant) meta.append(el('small', '', variant));
    if (relation && relation !== primary) meta.append(el('small', 'origin-label', relation));
    if (item.bestId) {
      const compare = link(
        fromHere(`compare/${run.id}/${item.bestId}`),
        'text-link compare-best',
        '与最佳对比',
        icon('compare', 14),
      );
      compare.id = `compare-best-${run.id}`;
      compare.setAttribute('aria-label', `${identity} · ${primary}，与最佳交付对比`);
      meta.append(compare);
    }
    if (run.reproducible === false) meta.append(el('small', 'limited', '引用未固定'));
    if (item.best) {
      const open = expanded.has(item.id);
      const { count, ties } = item.best;
      const rank = ties > 1 ? `${ties} 次并列最佳` : '同输入最佳';
      const toggle = button(
        ties > 1 ? `${count} 次交付 · ${rank}` : `${count} 次交付中最佳`,
        () => {
          if (open) expanded.delete(item.id);
          else expanded.add(item.id);
          sort('');
        },
        'result-history',
        'down',
      );
      toggle.id = `history-${item.id}`;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.title = `${rank}，${open ? '收起其他结果' : `查看全部 ${count} 次交付`}`;
      toggle.setAttribute('aria-label', `${identity}，${toggle.title}`);
      meta.append(toggle);
    }
    const heading = el('th', '', target, meta.childElementCount > 0 && meta);
    heading.scope = 'row';
    const row = el('tr', peer ? 'peer-result' : '', heading);
    for (const [key, name] of headers) {
      const reading = value(run, key);
      const cell = el(
        'td',
        view.chart?.metric === key ? 'key-metric' : '',
        el('span', 'mobile-label', name),
        el('div', 'cell-value', view.chart?.metric === key && scale?.(item.point ?? null), reading),
      );
      const raw = field(run, key);
      if (typeof raw === 'number') cell.title = String(raw);
      if (key === 'strategy' || (typeof reading === 'string' && reading.length > 24))
        cell.classList.add('long-value');
      row.append(cell);
    }
    row.onclick = event => {
      if (
        event.target instanceof Element &&
        !event.target.closest('a,button') &&
        !window.getSelection()?.toString()
      ) {
        target.focus({ preventScroll: true });
        target.click();
      }
    };
    row.append(el('td', 'row-link', icon('next', 16)));
    body.append(row);
  }
  const content = el('table', 'results-table', el('thead', '', header), body);
  content.setAttribute('aria-label', '任务成果');
  const previous = button(
    '上一页',
    () => {
      offset -= perPage;
      sort('');
      revealPage();
    },
    'plain',
    'back',
  );
  const next = button(
    '下一页',
    () => {
      offset += perPage;
      sort('');
      revealPage();
    },
    'plain',
    'next',
  );
  function revealPage() {
    const start = document.querySelector<HTMLElement>('.results-table .result-name');
    start?.focus({ preventScroll: true });
    document.querySelector('.result-tools')?.scrollIntoView({ block: 'start' });
  }
  previous.disabled = !offset;
  next.disabled = offset + perPage >= page.summary.visible;
  const footer = el(
    'footer',
    'result-pages',
    previous,
    `${offset + 1}–${offset + page.rows.length} / ${page.summary.visible}`,
    next,
  );
  return el(
    'div',
    '',
    el('div', 'table-viewport', content),
    page.summary.visible > perPage && footer,
  );
}

export function resultsPage(
  data: Dashboard,
  save: (view: View) => Promise<SavedView>,
  tree = false,
) {
  const root = el('section', 'results');
  const views = [...(data.views ?? [])];
  function render() {
    const dashboard = { ...data, views };
    const { id, view } = current(dashboard);
    const overviewData = overview(data, view);
    const summary = data.runs.some(run => run.recording)
      ? query(data.runs, view, 0, 0).summary
      : overviewData.summary;
    const picker = select(
      '选择视图',
      [
        ['all', baseView.title],
        ...views.map(
          item => [item.id, `${item.personal ? '个人 · ' : ''}${item.view.title}`] as const,
        ),
      ],
      id,
    );
    picker.id = 'view-picker';
    function chooseView(value: string) {
      expanded.clear();
      opened.clear();
      filteredGroups.clear();
      branches = false;
      chosen = value;
      custom = undefined;
      status = '';
      search = '';
      offset = 0;
      render();
      root.querySelector<HTMLSelectElement>('#view-picker')?.focus();
    }
    picker.onchange = () => chooseView(picker.value);
    const options = el('div');
    const adjust = button(
      '调整视图',
      () => {
        if (options.firstChild) {
          options.replaceChildren();
          adjust.setAttribute('aria-expanded', 'false');
          return;
        }
        adjust.setAttribute('aria-expanded', 'true');
        options.append(
          editor(
            data.runs,
            view,
            Boolean(data.grants.views && data.access === 'write'),
            async (next, persist) => {
              expanded.clear();
              opened.clear();
              filteredGroups.clear();
              branches = false;
              if (persist) {
                const saved = await save(next);
                if (!views.some(old => old.id === saved.id)) views.push(saved);
                chosen = saved.id;
                custom = undefined;
              } else custom = next;
              offset = 0;
              render();
            },
            () => {
              options.replaceChildren();
              adjust.setAttribute('aria-expanded', 'false');
              adjust.focus();
            },
          ),
        );
      },
      'plain adjust-view',
      'tune',
    );
    adjust.setAttribute('aria-expanded', 'false');
    adjust.id = 'adjust-view';
    adjust.title = '调整视图';
    adjust.setAttribute('aria-label', '调整视图');
    const reset = button(
      '还原',
      () => {
        custom = undefined;
        branches = false;
        offset = 0;
        render();
      },
      'plain reset-view',
      'refresh',
    );
    const performance = link(fromHere('performance'), 'button small', icon('opt', 16), '自主表现');
    performance.id = 'performance';
    performance.title = '查看整个视图的首次自主交付和人工介入情况';
    const heading = el(
      'div',
      'result-heading',
      el('div', 'inline', el('h1', '', '任务成果'), views.length > 0 && picker),
      !data.single && view.groupBy.length > 0 && overviewData.total > 0 && performance,
    );
    const progress = progressOverview(
      overviewData,
      run => displayName(dashboard, run) ?? title(run),
    );
    if (!summary.runs) {
      const content = data.runs.some(run => inView(run, baseView))
        ? empty(
            '这个视图还没有结果',
            '其他运行可能在视图范围之外。',
            button('查看全部成果', () => chooseView('all')),
          )
        : empty(
            '还没有可展示的成果',
            '任务尚在启动或没有可用的记录。',
            link('overview', 'button', '查看运行状态'),
          );
      root.replaceChildren(heading);
      if (progress) root.append(progress);
      root.append(content);
      return;
    }
    const text = el('input');
    text.type = 'search';
    text.value = search;
    text.id = 'search-results';
    text.placeholder = '任务名或 #编号';
    text.setAttribute('aria-label', '搜索任务和分组');
    const surface = el('div');
    const filter = select(
      '筛选交付状态',
      [
        ['', '全部状态'],
        ['attention', '需处理'],
        ['running', '进行中'],
        ['delivered', '已交付'],
        ['failed', '失败'],
        ['stopped', '已停止'],
        ...(data.runs.some(run => run.recording)
          ? [['recorded', '外部记录'] as [string, string]]
          : []),
      ],
      status,
    );
    filter.id = 'result-status';
    const layout = layoutSwitch('列表', tree, value => {
      if (tree !== value) location.hash = value ? '/relations' : '/results';
    });
    layout.group.id = 'result-layout';
    const matchCount = el('span', 'muted match-count');
    matchCount.setAttribute('role', 'status');
    const scope = data.runs.filter(run => inView(run, view));
    const onlyBranches = el('input');
    onlyBranches.type = 'checkbox';
    onlyBranches.checked = branches;
    onlyBranches.id = 'only-branches';
    onlyBranches.onchange = () => {
      branches = onlyBranches.checked;
      filteredGroups.clear();
      redraw();
    };
    const controls = el('div', 'tree-controls');
    const branchChoice = el('label', '', onlyBranches, '只看分支和重跑');
    const hasSources = scope.some(run => sourceOf(run));
    if (hasSources || branches) controls.append(branchChoice);
    let onlyMatch: RunSummary | undefined;
    function redraw() {
      controls.querySelector('.tree-toggle')?.remove();
      const id = numberedRun(data.runs, search);
      const filtered = scope.filter(run => {
        if (tree && branches && !sourceOf(run)) return false;
        if (status && status !== outcome(run)) return false;
        if (id !== undefined) return run.id === id;
        if (!search.trim()) return true;
        const content = [
          run.title,
          run.profile,
          displayName(dashboard, run),
          ...Object.values(run.metadata ?? {}),
        ];
        return content.some(item =>
          String(item ?? '')
            .toLowerCase()
            .includes(search.trim().toLowerCase()),
        );
      });
      onlyMatch = filtered.length === 1 ? filtered[0] : undefined;
      matchCount.textContent =
        search.trim() || status || (tree && branches) ? `匹配 ${filtered.length} 次运行` : '';
      if (!filtered.length) {
        const clear = button('清除筛选', () => {
          if (tree) branches = onlyBranches.checked = false;
          status = filter.value = '';
          search = text.value = '';
          offset = 0;
          redraw();
          text.focus();
        });
        surface.replaceChildren(empty('没有匹配的运行', '试试其他关键词，或显示全部状态。', clear));
        return;
      }
      if (tree) {
        const familiesInView = families(scope, view, filtered, data.runs);
        const foldState = search.trim() || status || branches ? filteredGroups : opened;
        const { panel, toggle } = treeList(familiesInView, 'results', foldState);
        if (toggle) controls.append(toggle);
        surface.replaceChildren(panel);
        return;
      }
      surface.replaceChildren(
        table(dashboard, filtered, view, key => {
          const left = surface.querySelector('.table-viewport')?.scrollLeft ?? 0;
          const active = document.activeElement?.id;
          if (key) {
            custom = {
              ...view,
              sort: {
                field: key,
                direction:
                  view.sort?.field === key && view.sort.direction === 'desc' ? 'asc' : 'desc',
              },
            };
            offset = 0;
            render();
          } else redraw();
          const table = root.querySelector('.table-viewport');
          if (table) table.scrollLeft = left;
          if (active) document.getElementById(active)?.focus({ preventScroll: true });
        }),
      );
    }
    filter.onchange = () => {
      status = filter.value;
      filteredGroups.clear();
      offset = 0;
      redraw();
    };
    text.onkeydown = event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      // A long chain may still be folded. Enter always opens a unique hit.
      if (tree && onlyMatch) {
        location.hash = `/${fromHere(`results/${onlyMatch.id}`)}`;
        return;
      }
      const matches = surface.querySelectorAll<HTMLAnchorElement>(
        'a.result-name, .singleton .tree-link, .family[open] .tree-row:not(.context) .tree-link',
      );
      if (!tree && matches.length === 1) matches[0]?.click();
      else matches[0]?.focus();
    };
    text.oninput = () => {
      search = text.value;
      filteredGroups.clear();
      offset = 0;
      redraw();
    };
    root.replaceChildren(heading);
    if (progress) root.append(progress);
    root.append(
      el(
        'div',
        'result-tools',
        el('div', 'layout-setting', layout.group, treeHelp(tree)),
        el('div', 'inline', el('label', 'search', icon('search', 16), text), filter),
        matchCount,
        el('div', 'view-actions', custom && reset, adjust),
      ),
      options,
    );
    if (view.groupBy.length && summary.ungrouped)
      root.append(
        el(
          'p',
          'muted ungrouped',
          `${summary.ungrouped} 次运行缺少任务标识，已单独列出。可在“调整视图”中重新选择分组字段。`,
        ),
      );
    if (tree) root.append(controls);
    root.append(surface);
    redraw();
  }
  render();
  return root;
}
