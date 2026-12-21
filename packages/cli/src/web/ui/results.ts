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
import { type Analyze, analysis } from './analysis.js';
import { badge, button, el, empty, icon, link, svg } from './elements.js';
import { originLabel } from './explore.js';
import { measure, number, phaseName, time, title, workflowInfo } from './language.js';
import { editor, label, select } from './view-editor.js';

const perPage = 40;
let chosen: string | undefined;
let custom: View | undefined;
let status = '';
let search = '';
let offset = 0;
const expanded = new Set<string>();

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
    return run.origin && withOrigin ? `${label} · ${originLabel(run.origin)}` : label;
  }
  const active = current(data).view;
  const primary = name(active);
  if (primary) return primary;
  for (const saved of data.views ?? []) {
    if (saved.personal || saved.view === active) continue;
    const fallback = name(saved.view);
    if (fallback) return fallback;
  }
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
    if (active) action.append(icon('down', 14));
    const cell = el('th', '', action);
    if (active)
      cell.setAttribute('aria-sort', view.sort?.direction === 'desc' ? 'descending' : 'ascending');
    header.append(cell);
  }
  const body = el('tbody');
  for (const item of page.rows) {
    const run = rows.get(item.id)!;
    const identity = item.group?.at(-1);
    const context = [
      ...(item.group?.slice(0, -1) ?? []),
      item.variant,
      identity === undefined ? time(run.registered) : title(run),
    ]
      .filter(text => text !== null && text !== undefined && text !== '')
      .map(String)
      .join(' · ');
    const target = link(
      `run/${run.id}`,
      'result-name',
      el(
        'strong',
        '',
        identity === undefined
          ? (displayName(dashboard, run, false) ?? title(run))
          : String(identity),
      ),
      el('small', '', context),
      run.origin && el('small', 'origin-label', originLabel(run.origin)),
      run.strategy &&
        !keys.includes('strategy') &&
        el(
          'small',
          'strategy-excerpt',
          run.strategySource === 'agent' ? '助手自述 · ' : '流程记录 · ',
          run.strategy,
        ),
    );
    const heading = el('th', '', target);
    if (run.reproducible === false) heading.append(el('span', 'limited', '引用未固定'));
    if (item.best) {
      const open = expanded.has(item.id);
      const { count, ties } = item.best;
      const rank = ties > 1 ? `${ties} 次并列最佳` : '同输入最佳';
      const toggle = button(
        open ? '收起其他结果' : `查看全部 ${count} 次交付`,
        () => {
          if (open) expanded.delete(item.id);
          else expanded.add(item.id);
          sort('');
          document.getElementById(toggle.id)?.focus({ preventScroll: true });
        },
        'result-history',
        'down',
      );
      toggle.id = `history-${item.id}`;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', `${identity}，${toggle.textContent}`);
      heading.append(el('div', 'result-ranking', el('span', '', rank), toggle));
    }
    const row = el('tr', '', heading);
    for (const [key, name] of headers) {
      const cell = el(
        'td',
        '',
        el('span', 'mobile-label', name),
        el(
          'div',
          'cell-value',
          view.chart?.metric === key && scale?.(item.point ?? null),
          value(run, key),
        ),
      );
      row.append(cell);
    }
    row.onclick = event => {
      if (
        event.target instanceof Element &&
        !event.target.closest('a,button') &&
        !window.getSelection()?.toString()
      )
        target.click();
    };
    body.append(row);
  }
  const content = el('table', 'results-table', el('thead', '', header), body);
  content.setAttribute('aria-label', '任务成果');
  const previous = button(
    '上一页',
    () => {
      offset -= perPage;
      sort('');
    },
    'plain',
    'back',
  );
  const next = button(
    '下一页',
    () => {
      offset += perPage;
      sort('');
    },
    'plain',
    'next',
  );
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
    'table-viewport',
    page.rows.length ? content : empty('没有匹配的运行', '请调整筛选条件或切换到全部成果。'),
    page.summary.visible > perPage && footer,
  );
}

export function resultsPage(
  data: Dashboard,
  save: (view: View) => Promise<SavedView>,
  analyze: Analyze,
) {
  const root = el('section', 'results');
  const views = [...(data.views ?? [])];
  function render() {
    const dashboard = { ...data, views };
    const { id, view } = current(dashboard);
    const outside = data.runs.filter(
      run => outcome(run) === 'attention' && inView(run, baseView) && !inView(run, view),
    );
    const pending =
      outside[0] &&
      link(
        `run/${outside[0].id}`,
        'view-pending',
        icon('inbox', 15),
        `其他视图有 ${outside.length} 项待处理`,
      );
    const { summary } = query(data.runs, view, 0, 0);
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
    picker.onchange = () => {
      expanded.clear();
      chosen = picker.value;
      custom = undefined;
      status = '';
      search = '';
      offset = 0;
      render();
      root.querySelector<HTMLSelectElement>('#view-picker')?.focus();
    };
    const options = el('div');
    const adjust = button(
      '调整视图',
      () => {
        if (options.firstChild) {
          options.replaceChildren();
          return;
        }
        options.append(
          editor(
            data.runs,
            view,
            Boolean(data.grants.views && data.access === 'write'),
            async (next, persist) => {
              expanded.clear();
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
              adjust.focus();
            },
          ),
        );
      },
      'button',
      'layouts',
    );
    const reset = button(
      '还原',
      () => {
        custom = undefined;
        offset = 0;
        render();
      },
      'plain',
      'refresh',
    );
    const facts = [
      ...(view.groupBy.length
        ? [`${summary.tasks} 项任务`, `${summary.deliveredTasks} 项已交付`]
        : []),
      `${summary.runs} 次运行`,
      ...(view.groupBy.length ? [] : [`${summary.delivered} 次已交付`]),
      ...(summary.attention ? [`${summary.attention} 次需处理`] : []),
      ...(summary.latest ? [`更新于 ${time(summary.latest)}`] : []),
    ];
    const heading = el(
      'div',
      'result-heading',
      el('div', '', el('h1', '', '任务成果'), el('p', 'muted', facts.join(' · '), pending)),
      el(
        'div',
        'view-actions',
        custom && reset,
        picker,
        adjust,
        !data.single &&
          view.groupBy.length > 0 &&
          button('自主表现', () => analysis(view, analyze), 'button', 'opt'),
      ),
    );
    const text = el('input');
    text.type = 'search';
    text.value = search;
    text.id = 'search-results';
    text.placeholder = '搜索任务和分组';
    text.setAttribute('aria-label', text.placeholder);
    const surface = el('div');
    const tabs = el('div', 'result-tabs');
    function redraw() {
      const filtered = data.runs.filter(run => {
        if (!inView(run, view) || (status && status !== outcome(run))) return false;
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
      surface.replaceChildren(
        table(dashboard, filtered, view, key => {
          if (!key) {
            redraw();
            return;
          }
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
        }),
      );
    }
    for (const [key, caption] of [
      ['', '全部'],
      ['attention', '需处理'],
      ['running', '进行中'],
      ['delivered', '已交付'],
      ['failed', '失败'],
      ['stopped', '已停止'],
    ] as const) {
      const action = button(
        caption,
        () => {
          status = key;
          offset = 0;
          for (const child of tabs.children)
            child.setAttribute('aria-pressed', String(child === action));
          redraw();
        },
        'mode',
      );
      action.setAttribute('aria-pressed', String(status === key));
      tabs.append(action);
    }
    text.oninput = () => {
      search = text.value;
      offset = 0;
      redraw();
    };
    root.replaceChildren(
      heading,
      options,
      el('div', 'result-tools', tabs, el('label', 'search', icon('search', 16), text)),
    );
    if (view.groupBy.length && summary.ungrouped)
      root.append(
        el(
          'p',
          'muted ungrouped',
          `${summary.ungrouped} 次运行缺少任务标识，已单独列出。可在“调整视图”中重新选择分组字段。`,
        ),
      );
    root.append(surface);
    redraw();
  }
  render();
  return root;
}
