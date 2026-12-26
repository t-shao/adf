import type { Dashboard } from '../contracts.js';
import { help } from './dialogs.js';
import { button, el, type Icon, icon, iconButton, link, svg } from './elements.js';
import { comparisonAvailable } from './language.js';
import { backLabel, fromHere } from './routes.js';

export type Page =
  | 'firstRun'
  | 'results'
  | 'overview'
  | 'workflows'
  | 'presets'
  | 'run'
  | 'performance'
  | 'compare'
  | 'learning';
export const captions: Record<Page, string> = {
  firstRun: '工作台',
  overview: '运行',
  results: '成果',
  workflows: '工作流',
  presets: '任务预设',
  run: '任务详情',
  compare: '运行对比',
  performance: '自主表现',
  learning: '经验与改进',
};

let collapsed = false;
let resultsHome = 'results';
let libraryHome = 'learning';

function activePage(page: Page, showCompare: boolean, fromResults: boolean, back?: string): Page {
  if (page === 'performance') return 'results';
  if (page === 'run') return fromResults ? 'results' : 'overview';
  if (page === 'compare' && !showCompare) return back?.startsWith('run/') ? 'overview' : 'results';
  return page === 'firstRun' ? 'overview' : page;
}

function brand() {
  const mark = svg('svg', { width: 30, height: 30, viewBox: '0 0 32 32', 'aria-hidden': 'true' });
  mark.append(
    svg('path', { d: 'M1 27 13.5 5a3 3 0 0 1 5 0L31 27h-8L16 14 9 27Z', fill: 'currentColor' }),
    svg('path', { d: 'm11 27 5-9 5 9Z', fill: '#8598fc' }),
  );
  const logo = link('', 'brand', mark, el('span', '', 'ADF'));
  logo.setAttribute('aria-label', 'ADF');
  return logo;
}

export function shell(
  data: Dashboard,
  page: Page,
  developer: boolean,
  switchMode: (dev: boolean) => void,
  refresh: () => void,
  fromResults = false,
  back?: string,
  runPath?: string,
) {
  const nav = el('nav', 'nav');
  nav.setAttribute('aria-label', '主导航');
  const showCompare = developer || comparisonAvailable(data.runs);
  const active = activePage(page, showCompare, fromResults, back);
  if (page === 'results') resultsHome = location.hash === '#/relations' ? 'relations' : 'results';
  if (
    page === 'learning' &&
    /^#\/learning\/[a-f0-9]{64}\/(all|reviews|versions)(\/\d+)?$/.test(location.hash)
  )
    libraryHome = location.hash.slice(2);
  const entry = (pageName: Page, name: Icon, path: string = pageName) => {
    const item = link(path, 'nav-item', icon(name), el('span', 'nav-label', captions[pageName]));
    if (pageName === active) item.setAttribute('aria-current', 'page');
    nav.append(item);
  };
  if (!data.single) {
    entry('results', 'daily', resultsHome);
    entry('overview', 'inbox', runPath ? fromHere(runPath) : 'overview');
    if (data.grants.memory) entry('learning', 'opt', libraryHome);
    entry('workflows', 'branch');
    if (data.presets.length) entry('presets', 'layouts');
    if (showCompare) {
      const target = page === 'compare' ? location.hash.slice(2) : fromHere('compare');
      entry('compare', 'compare', developer ? 'compare' : target);
    }
  }
  const options = el('div', 'workspace-options');
  options.popover = 'auto';
  options.id = 'workspace-options';
  const more = iconButton('工作台选项', 'more', null);
  more.id = 'more';
  more.popoverTargetElement = options;
  const change = () => {
    options.hidePopover();
    switchMode(!developer);
  };
  const guide = () => {
    options.hidePopover();
    help(data);
  };
  options.append(
    el('span', 'muted', data.single ? '本机任务' : '本机工作区'),
    button('使用帮助', guide, 'plain', 'help'),
    button(
      developer ? '切换到日常视图' : '切换到开发视图',
      change,
      'plain',
      developer ? 'daily' : 'code',
    ),
  );
  const reload = iconButton('刷新状态', 'refresh', refresh);
  reload.id = 'refresh';
  const toggle = iconButton('收起任务列表', 'collapse', () => update(!collapsed));
  toggle.id = 'toggle-list';
  toggle.setAttribute('aria-controls', 'tasks');
  const top = el(
    'header',
    'topbar',
    brand(),
    nav,
    el(
      'div',
      'tools',
      data.access === 'read' && el('span', 'readonly', '只读'),
      developer && button('退出开发视图', change, 'plain leave-dev', 'code'),
      page === 'run' && !data.single && !fromResults && toggle,
      reload,
      more,
      options,
    ),
  );
  const pageRoot = el('main', 'content');
  pageRoot.id = 'content';
  pageRoot.tabIndex = -1;
  const workspace = el('div', 'workspace', pageRoot);
  if (data.access === 'busy')
    pageRoot.append(
      el('div', 'notice', '其他客户端正在使用工作区，暂时只能查看。对方退出后将自动恢复操作。'),
    );
  const body = el('div');
  if (!data.single && (page === 'run' || back)) {
    if (fromResults) pageRoot.classList.add('focused-result');
    const previous = back ?? (fromResults ? 'results' : 'overview');
    const backLink = link(
      previous,
      back ? 'back-list text-link return-source' : 'back-list text-link',
      icon('back', 16),
      backLabel(previous),
    );
    backLink.onclick = event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (history.state?.previous !== backLink.hash) return;
      event.preventDefault();
      history.back();
    };
    if (runPath) {
      pageRoot.append(
        el(
          'div',
          'route-bar',
          backLink,
          link(fromHere(runPath), 'text-link', icon('inbox', 16), '在运行中查看'),
        ),
      );
    } else pageRoot.append(backLink);
  }
  if (page !== 'overview') pageRoot.append(body);
  function update(value: boolean) {
    collapsed = value;
    workspace.classList.toggle('focused', value);
    toggle.title = value ? '展开任务列表' : '收起任务列表';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(!value));
    toggle.replaceChildren(icon(value ? 'expand' : 'collapse'));
  }
  update(collapsed);
  return { top, workspace, pageRoot, body, showList: () => update(false) };
}
