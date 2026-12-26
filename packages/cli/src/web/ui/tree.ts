import type { RunSummary } from '../contracts.js';
import { badge, button, el, icon, lazyFold, link, setFoldOpen } from './elements.js';
import { help } from './help.js';
import { measure, metricName, time, title } from './language.js';
import { type Branch, type Family, relationLabel, sourceOf } from './lineage.js';
import { fromHere, returnPath, via } from './routes.js';

export function layoutSwitch(list: string, tree: boolean, change: (tree: boolean) => void) {
  const first = button(list, () => change(false), '', 'daily');
  const second = button('关系图', () => change(true), '', 'branch');
  const group = el('div', 'layout-switch', first, second);
  const update = (active: boolean) => {
    first.setAttribute('aria-pressed', String(!active));
    second.setAttribute('aria-pressed', String(active));
  };
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '展示方式');
  update(tree);
  return { group, update };
}

export function treeHelp(tree: boolean, queue = false) {
  if (!tree) {
    return queue
      ? help('如何查看运行', 'queue', [
          ['按状态', '优先显示需处理和正在进行的运行。搜索或筛选时保留当前打开的任务。'],
          ['关系图', '追溯探索和重跑的来源。可输入 #7 查找第 7 次运行。'],
        ])
      : help('如何查看成果', 'results', [
          ['列表', '按视图展示成果。点开最佳成绩旁的次数，查看同一输入下的其他交付。'],
          ['关系图', '展开每次运行，查看来源或对比尝试。可输入 #7 查找第 7 次运行。'],
          ['筛选', '搜索和状态只筛选下方的运行，上方保留整个视图的进度。'],
        ]);
  }
  return help('如何读关系图', 'relations', [
    ['分组', '按视图中的任务标识归组。没有连线的运行各自独立。'],
    ['实线', '从某一轮的方案或流程状态继续探索。'],
    ['虚线', '从原运行选择「再运行一次」，使用当前预设重新开始。'],
    ['来源', '筛选时保留上游运行，不计入匹配数。输入 #7 可查工作区第 7 次启动的运行。'],
  ]);
}

function rail(row: Branch, previous?: RunSummary) {
  const lines = el('span', 'rail');
  lines.setAttribute('aria-hidden', 'true');
  for (const [index, more] of row.lanes.entries()) {
    const lane = el('span', more ? 'through' : '');
    if (index === row.depth - 1) lane.classList.add('elbow');
    lines.append(lane);
  }
  const point = el('span', row.children ? 'tree-point continuing' : 'tree-point');
  if (row.depth > row.lanes.length && previous === row.parent) point.classList.add('straight');
  lines.append(point);
  return lines;
}

function canCompare(run?: RunSummary) {
  return run && run.phase !== 'unavailable' && run.phase !== 'starting';
}

function branchRow(
  row: Branch,
  caption: string,
  place: Place,
  href: string,
  selected: string | undefined,
  previous: RunSummary | undefined,
  reference?: RunSummary,
) {
  const { run, context } = row;
  const active = selected === run.id;
  const when = run.registered ?? run.updated;
  const item = el('li', 'tree-row');
  if (run.rerunOf) item.classList.add('rerun');
  if (context) item.classList.add('context');
  const name = el(
    'span',
    'tree-label',
    el('span', 'tree-index', `#${row.number}`),
    el('strong', '', caption),
    row.depth > row.lanes.length && el('small', '', `来自 #${row.sourceNumber}`),
    context && el('small', '', '来源'),
  );
  const score = run.score !== undefined ? measure(run) : '';
  const record = link(
    href,
    'tree-link',
    rail(row, previous),
    name,
    badge(run),
    el(
      'span',
      'tree-meta',
      el('span', 'tree-score', score && el('small', '', metricName(run)), score),
      el('time', 'muted', time(when, 'full')),
    ),
  );
  record.id = `tree-${place}-${run.id}`;
  if (active) {
    record.setAttribute('aria-current', 'page');
    if (place === 'detail') record.removeAttribute('href');
  }
  if (row.parent) {
    const number = row.sourceNumber ? `#${row.sourceNumber} · ` : '';
    const source = `来源 ${number}${title(row.parent)} · ${time(row.parent.registered, 'full')}`;
    record.title = source;
    record.setAttribute('aria-description', source);
  }
  item.append(record);
  if (!active && reference && canCompare(reference) && canCompare(run)) {
    const [base, candidate] = sourceOf(reference) === run.id ? [run, reference] : [reference, run];
    const prefix = place === 'detail' ? '与当前' : row.parent ? '与来源' : '与首条';
    const action = link(
      fromHere(`compare/${candidate.id}/${base.id}`),
      'tree-compare text-link',
      icon('compare', 15),
      el('span', '', el('span', 'compare-prefix', prefix), '对比'),
    );
    action.setAttribute(
      'aria-label',
      `对比 #${row.number} ${caption} 和${title(reference)}（${time(reference.registered ?? reference.updated, 'full')}）`,
    );
    action.id = `compare-${place}-${run.id}`;
    item.append(action);
  }
  return item;
}

type Place = 'results' | 'queue' | 'detail';
function rowName(family: Family, row: Branch) {
  if (family.rows.length === 1) {
    return row.label === family.name || row.label.startsWith(`${family.name} · `)
      ? row.label
      : `${family.name} · ${row.label}`;
  }
  return row.label === family.name && !sourceOf(row.run) ? '独立启动' : row.label;
}

function rows(family: Family, place: Place, selected?: string, fromResults = false) {
  const list = el('ol', 'tree-list');
  const anchor = family.rows.find(row => row.run.id === selected)?.run;
  const baseline = family.rows.find(row => !row.context && !row.parent && canCompare(row.run))?.run;
  const back =
    place === 'results' ? 'relations' : place === 'detail' ? returnPath(location.hash) : undefined;
  const target = place === 'results' || fromResults ? 'results' : 'run';
  for (const [index, row] of family.rows.entries()) {
    const href = via(`${target}/${row.run.id}`, back);
    const reference = anchor ?? row.parent ?? (row.context ? undefined : baseline);
    const item = branchRow(
      row,
      rowName(family, row),
      place,
      href,
      selected,
      family.rows[index - 1]?.run,
      place !== 'queue' && reference !== row.run ? reference : undefined,
    );
    list.append(item);
  }
  return list;
}

export function treeList(
  groups: Family[],
  place: 'queue' | 'results',
  opened: Map<string, boolean>,
  selected?: string,
) {
  const panel = el('div', 'run-tree');
  const compact = groups.reduce((total, family) => total + family.rows.length, 0) > 100;
  const sections: HTMLDetailsElement[] = [];
  const all = button(
    '收起全部',
    () => {
      const expand = !sections.some(section => section.open);
      for (const section of sections) {
        section.open = expand;
        opened.set(section.id, expand);
      }
      updateButton();
    },
    'plain tree-toggle',
  );
  function updateButton() {
    all.textContent = sections.some(section => section.open) ? '收起全部' : '展开全部';
  }
  for (const family of groups) {
    if (family.rows.length === 1) {
      const list = rows(family, place, selected);
      list.classList.add('singleton');
      panel.append(list);
      continue;
    }
    const key = `family-${family.rows[0]!.run.id}`;
    const hits = family.rows.filter(row => !row.context).length;
    const count = hits < family.rows.length ? `匹配 ${hits} 次` : `${hits} 次运行`;
    const section = lazyFold(
      el('span', 'family-title', el('strong', '', family.name), el('small', 'muted', count)),
      key,
      () => rows(family, place, selected),
    );
    section.classList.add('family');
    const current = selected !== undefined && family.rows.some(row => row.run.id === selected);
    if (current) section.dataset.current = 'true';
    setFoldOpen(section, opened.get(key) ?? (current || !compact));
    section.ontoggle = () => {
      if (!section.isConnected) return;
      opened.set(key, section.open);
      updateButton();
    };
    sections.push(section);
    panel.append(section);
  }
  updateButton();
  return { panel, toggle: sections.length > 1 ? all : undefined };
}

export function relations(run: RunSummary, family: Family | undefined, fromResults: boolean) {
  const label = relationLabel(run);
  const current = family?.rows.find(row => row.run.id === run.id);
  const parent = current?.parent;
  const count = family?.rows.length ?? 1;
  if (!label && count === 1) return;
  const panel = el('section', 'run-relations');
  if (parent && label) {
    const round = run.origin ? `/round/${run.origin.round}` : '';
    const path = fromResults ? 'results' : 'run';
    const linkTo = fromHere(`${path}/${parent.id}${round}`);
    panel.append(
      el(
        'div',
        'origin-row',
        el('span', 'muted', run.origin ? '探索起点' : '重跑来源'),
        link(
          linkTo,
          'text-link',
          current.sourceNumber && `#${current.sourceNumber} · `,
          run.origin ? label : time(parent.registered, 'full'),
          icon('arrow', 14),
        ),
        run.origin?.mode === 'state' &&
          el('small', 'muted', `继承 ${run.origin.offset} 轮，以下只统计新增轮次`),
      ),
    );
  } else if (label) panel.append(el('span', 'muted', label, ' · 来源暂不可见'));
  if (family && count > 1) {
    const tree = lazyFold(
      el('span', 'inline', icon('branch', 16), `关联运行 · ${count} 次`),
      'related-runs',
      () => rows(family, 'detail', run.id, fromResults),
    );
    panel.append(tree);
  }
  return panel;
}
