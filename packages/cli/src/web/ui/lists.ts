import { baseView, type View } from '../../analysis/model.js';
import type { Dashboard, Preset, RunSummary } from '../contracts.js';
import {
  badge,
  button,
  el,
  empty,
  heading,
  icon,
  link,
  setFoldOpen,
  symbol,
  writeButton,
} from './elements.js';
import { needsAttention, outcome, phaseName, time, title, tone, workflowInfo } from './language.js';
import { families, numberedRun, relationLabel } from './lineage.js';
import { layoutSwitch, treeHelp, treeList } from './tree.js';

export interface Filter {
  query: string;
  status: string;
}

export type OpenPreset = (preset?: Preset) => void;

export function preferred(runs: RunSummary[], filter: Filter, selected?: string) {
  const visible = filterRuns(runs, filter);
  const previous = visible.find(run => run.id === selected);
  return (
    previous ??
    visible.find(needsAttention) ??
    visible.find(run => tone(run) === 'live') ??
    visible[0]
  );
}

function taskRow(run: RunSummary, selected?: string) {
  const item = link(
    `run/${run.id}`,
    'queue-item',
    el('strong', '', title(run)),
    badge(run),
    el('span', 'muted', outcome(run)),
    el('time', 'muted', time(run.registered ?? run.updated, 'full')),
  );
  item.id = `task-${run.id}`;
  item.title = `${title(run)} · ${time(run.updated, 'full')} 更新`;
  if (run.id === selected) item.setAttribute('aria-current', 'page');
  return el('li', '', item);
}

const filters: Record<string, string> = {
  all: '全部状态',
  wait: '待我处理',
  live: '进行中',
  good: '已完成',
  short: '未达目标',
  bad: '异常',
  neutral: '已停止或拒绝',
};

export function filterRuns(runs: RunSummary[], filter: Filter) {
  const query = filter.query.trim().toLowerCase();
  const id = numberedRun(runs, query);
  return runs.filter(
    run =>
      (filter.status === 'all' ||
        (filter.status === 'wait' ? needsAttention(run) : tone(run) === filter.status)) &&
      (id !== undefined
        ? run.id === id
        : [
            title(run),
            relationLabel(run),
            run.workflow ? workflowInfo(run.workflow).name : '',
            phaseName(run),
            outcome(run),
          ]
            .join(' ')
            .toLowerCase()
            .includes(query)),
  );
}

function searchBox(name: string, placeholder = name) {
  const input = el('input');
  input.type = 'search';
  input.placeholder = placeholder;
  input.setAttribute('aria-label', name);
  return { input, label: el('label', 'search', icon('search', 17), input) };
}

function taskGroups(
  content: HTMLElement,
  results: RunSummary[],
  waiting: string,
  selected?: string,
) {
  const groups: [string, RunSummary[]][] = [
    [waiting, results.filter(needsAttention)],
    ['进行中', results.filter(run => tone(run) === 'live')],
    ['运行历史', results.filter(run => !needsAttention(run) && tone(run) !== 'live')],
  ];
  for (const [name, entries] of groups) {
    if (!entries.length) continue;
    const list = el('ul');
    for (const run of entries) list.append(taskRow(run, selected));
    content.append(el('h3', 'queue-section', name, el('span', '', entries.length)), list);
  }
}

/** Keep the actual input nodes mounted while polling or switching tasks. */
export function taskQueue(filter: Filter) {
  let runs: RunSummary[] = [];
  let named: RunSummary[] = [];
  let selected: string | undefined;
  let waiting = '待处理';
  let view = baseView;
  let tree = false;
  let pickedLayout = false;
  const opened = new Map<string, boolean>();
  const filteredGroups = new Map<string, boolean>();
  let openPreset: OpenPreset;
  const panel = el('aside', 'queue');
  panel.id = 'tasks';
  panel.setAttribute('aria-label', '任务列表');
  const { input: search, label } = searchBox('搜索任务', '任务名或 #编号');
  search.id = 'search';
  search.value = filter.query;
  const select = el('select');
  select.id = 'select-status';
  select.setAttribute('aria-label', '筛选状态');
  for (const [value, label] of Object.entries(filters)) select.add(new Option(label, value));
  const recorded = new Option('外部记录', 'recorded');
  select.add(recorded);
  select.value = filter.status;
  const waitOption = Array.from(select.options).find(item => item.value === 'wait')!;
  const content = el('div', 'queue-content');
  const count = el('span', 'count');
  count.setAttribute('aria-live', 'polite');
  const start = writeButton('新建任务', () => openPreset(), 'button primary', 'plus', 'start');
  const title = el('div', 'section-heading');
  const controls = el('div', 'toolbar', label, select);
  const guide = el('div', 'queue-help', treeHelp(tree, true));
  const layout = layoutSwitch('按状态', tree, active => {
    if (tree === active) return;
    pickedLayout = true;
    tree = active;
    layout.update(tree);
    guide.replaceChildren(treeHelp(tree, true));
    render();
    content.scrollTop = 0;
    if (selected) revealSelection();
  });
  function revealSelection() {
    const family = content.querySelector<HTMLDetailsElement>('details[data-current]');
    if (family) setFoldOpen(family, true);
    const current = content.querySelector<HTMLElement>('[aria-current]');
    if (!current || content.scrollHeight <= content.clientHeight) return;
    const frame = content.getBoundingClientRect();
    const item = current.getBoundingClientRect();
    if (item.top < frame.top) content.scrollTop += item.top - frame.top;
    else if (item.bottom > frame.bottom) content.scrollTop += item.bottom - frame.bottom;
  }
  function clear() {
    search.value = '';
    select.value = 'all';
    change();
    search.focus();
  }
  function render() {
    const results = filterRuns(named, filter);
    count.textContent =
      results.length === runs.length ? String(runs.length) : `${results.length} / ${runs.length}`;
    content.replaceChildren();
    const current = named.find(item => item.id === selected);
    const groups = tree ? families(runs, view, results) : undefined;
    if (
      current &&
      !results.includes(current) &&
      !groups?.some(group => group.rows.some(row => row.run.id === current.id))
    ) {
      content.append(
        el('h3', 'queue-section', '当前任务 · 不在筛选结果中'),
        el('ul', '', taskRow(current, selected)),
      );
    }
    if (!results.length) {
      content.append(
        runs.length
          ? empty('没有匹配的任务', '试试其他关键词或清除筛选条件。', button('清除筛选', clear))
          : empty(
              '还没有任务',
              '从已配置的预设开始第一次运行。',
              link('presets', 'button', '浏览预设'),
            ),
      );
      return;
    }
    if (groups) {
      const state = filter.query.trim() || filter.status !== 'all' ? filteredGroups : opened;
      content.append(treeList(groups, 'queue', state, selected).panel);
    } else taskGroups(content, results, waiting, selected);
  }
  function change() {
    filter.query = search.value;
    filter.status = select.value;
    filteredGroups.clear();
    render();
    content.scrollTop = 0;
  }
  search.oninput = change;
  select.onchange = change;
  search.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      const next = preferred(named, filter);
      if (next) location.hash = `/run/${next.id}`;
    }
  };
  panel.append(title, el('div', 'layout-setting', layout.group, guide), controls, content);
  return {
    panel,
    revealSelection,
    update(
      data: Dashboard,
      open: OpenPreset,
      options: {
        id: string | undefined;
        view: View;
        named: RunSummary[];
        fromGraph: boolean | undefined;
      },
    ) {
      const { id } = options;
      if (!pickedLayout && options.fromGraph && !tree) {
        tree = true;
        layout.update(tree);
        guide.replaceChildren(treeHelp(tree, true));
      }
      view = options.view;
      openPreset = open;
      runs = data.runs;
      recorded.hidden = !runs.some(run => run.recording);
      named = options.named;
      selected = id;
      const heading = el(id ? 'h2' : 'h1', '', '任务列表', count);
      title.replaceChildren(heading);
      if (data.grants.run && data.access === 'write' && data.presets.some(item => item.revision))
        title.append(start);
      waiting =
        data.access === 'write' && (data.grants.decide || data.grants.resume)
          ? '待我处理'
          : '待处理';
      waitOption.text = waiting;
      const offset = content.scrollTop;
      render();
      content.scrollTop = offset;
    },
  };
}

function presetRows(presets: Preset[], open: OpenPreset, enabled: boolean, dialog: boolean) {
  const list = el('ul', 'presets');
  for (const preset of presets) {
    const pick = writeButton('选择', () => open(preset), 'button small', undefined, 'start');
    pick.setAttribute('aria-label', `选择${preset.title}`);
    list.append(
      el(
        'li',
        'preset-row',
        symbol(preset.workflow),
        el(
          'div',
          'grow',
          el(dialog ? 'h3' : 'h2', '', preset.title),
          preset.description && el('p', 'muted', preset.description),
          el(
            'small',
            'muted',
            preset.workflow
              ? `${workflowInfo(preset.workflow).name} · 最多 ${preset.limit} 轮${preset.agent ? ' · 使用助手' : ''}`
              : preset.issue === 'runner'
                ? '助手未获本机授权，请检查运行配置。'
                : '预设暂不可用，请检查本机模板和权限文件。',
          ),
        ),
        !dialog &&
          preset.revision &&
          preset.workflow &&
          link(
            `workflows/${preset.revision}`,
            'text-link preview-link',
            icon('branch', 16),
            '预览流程',
          ),
        enabled && preset.revision && pick,
      ),
    );
  }
  return list;
}

export function presetList(presets: Preset[], open: OpenPreset, enabled: boolean, dialog = false) {
  const list = presetRows(presets, open, enabled, dialog);
  const panel = el('div', 'preset-browser');
  if (presets.length > 5) {
    const { input: search, label } = searchBox('搜索预设', '搜索预设名称或说明');
    const rows = Array.from(list.children, (row, index) => {
      const { title, description, workflow } = presets[index]!;
      const text = [title, description, workflow && workflowInfo(workflow).name]
        .join(' ')
        .toLowerCase();
      return { row, text };
    });
    const hint = el('p', 'muted', '没有匹配的预设，请换一个关键词。');
    hint.setAttribute('role', 'status');
    hint.hidden = true;
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      let found = 0;
      for (const { row, text } of rows) {
        const match = text.includes(query);
        row.toggleAttribute('hidden', !match);
        if (match) found++;
      }
      hint.hidden = found > 0;
      list.scrollTop = 0;
    };
    search.onkeydown = event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      // Prevent Enter from activating the newly focused close button in the next dialog.
      event.preventDefault();
      const matches = list.querySelectorAll<HTMLButtonElement>('li:not([hidden]) button:enabled');
      if (matches.length === 1) matches[0]!.click();
    };
    panel.append(label, hint);
  }
  panel.append(list);
  return panel;
}

export function presetsPage(data: Dashboard, open: OpenPreset, firstRun = false) {
  const enabled = data.grants.run && data.access === 'write';
  const ready = enabled && data.presets.some(item => item.revision);
  if (!data.presets.length) {
    return empty(
      firstRun ? '等待第一次运行' : '还没有任务预设',
      '在本机从工作流启动任务，进展和结果会自动出现在这里。',
      !firstRun && link('overview', 'button', '查看运行'),
    );
  }
  const headline = firstRun ? (ready ? '开始第一个任务' : '还没有任务') : '任务预设';
  return el(
    'div',
    'preset-page',
    heading(headline),
    firstRun &&
      ready &&
      el('p', 'muted preset-hint', '选择一项预设，确认后开始运行。进展和结果会显示在这里。'),

    !enabled &&
      data.access !== 'busy' &&
      el('p', 'muted preset-hint', '本次会话仅可浏览预设。启动任务需要本机授权。'),
    enabled &&
      !ready &&
      el('p', 'muted preset-hint', '预设暂时无法启动，请按下方提示检查本机配置。'),
    presetList(data.presets, open, enabled),
  );
}
