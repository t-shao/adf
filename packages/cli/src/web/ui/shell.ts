import type { Dashboard } from '../contracts.js';
import { help } from './dialogs.js';
import { button, el, type Icon, icon, iconButton, link, svg } from './elements.js';

export type Page = 'firstRun' | 'results' | 'overview' | 'presets' | 'run' | 'compare' | 'learning';
export const captions: Record<Page, string> = {
  firstRun: '工作台',
  overview: '运行',
  results: '成果',
  presets: '任务预设',
  run: '任务详情',
  compare: '运行对比',
  learning: '改进',
};

let collapsed = false;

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
) {
  const nav = el('nav', 'nav');
  nav.setAttribute('aria-label', '主导航');
  const entry = (pageName: Page, name: Icon) => {
    const item = link(
      pageName,
      'nav-item',
      icon(name),
      el('span', 'nav-label', captions[pageName]),
    );
    if (pageName === page || (pageName === 'overview' && (page === 'run' || page === 'firstRun')))
      item.setAttribute('aria-current', 'page');
    nav.append(item);
  };
  if (!data.single) {
    entry('results', 'daily');
    entry('overview', 'inbox');
    if (data.grants.memory) entry('learning', 'opt');
    if (data.presets.length || data.grants.run) entry('presets', 'layouts');
    if (developer) entry('compare', 'compare');
  }
  const daily = button('日常', () => switchMode(false), 'mode', 'daily');
  const dev = button('开发', () => switchMode(true), 'mode', 'code');
  daily.id = 'daily-mode';
  dev.id = 'dev-mode';
  daily.setAttribute('aria-pressed', String(!developer));
  dev.setAttribute('aria-pressed', String(developer));
  const mode = el('div', 'modes', daily, dev);
  mode.setAttribute('role', 'group');
  mode.setAttribute('aria-label', '查看模式');
  const reload = iconButton('刷新状态', 'refresh', refresh);
  reload.id = 'refresh';
  const toggle = iconButton('收起任务列表', 'collapse', () => update(!collapsed));
  toggle.id = 'toggle-list';
  toggle.setAttribute('aria-controls', 'tasks');
  const top = el(
    'header',
    'topbar',
    brand(),
    page === 'run' && !data.single && toggle,
    nav,
    el(
      'div',
      'tools',
      el('span', 'machine', icon('monitor', 16), data.single ? '本机任务' : '本机工作区'),
      data.access === 'read' && el('span', 'readonly', '只读'),
      mode,
      reload,
      iconButton('使用帮助', 'help', () => help(data)),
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
  if (page === 'run' && !data.single) {
    pageRoot.append(
      link(
        '',
        'back-list text-link',
        icon('back', 16),
        data.views?.length ? '返回成果' : '返回任务列表',
      ),
    );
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
