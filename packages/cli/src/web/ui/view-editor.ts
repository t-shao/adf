import { field, fields, type Scalar, type View } from '../../analysis/model.js';
import type { RunSummary } from '../contracts.js';
import { button, el } from './elements.js';

const names: Record<string, string> = {
  outcome: '交付状态',
  profile: '任务预设',
  title: '任务名称',
  workflow: '工作流',
  phase: '运行状态',
  score: '最佳成绩',
  targetMet: '达到目标',
  updated: '最后更新',
  registered: '启动时间',
  revision: '配置版本',
  strategy: '获选策略',
  strategySource: '策略来源',
  'usage.rounds': '使用轮数',
};

export function label(key: string, runs: RunSummary[]) {
  if (Object.hasOwn(names, key)) return names[key]!;
  if (key.startsWith('metrics.')) {
    const metric = key.slice(8);
    const definitions = new Set(runs.map(run => run.labels?.[metric]?.label).filter(Boolean));
    if (definitions.size === 1) return [...definitions][0]!;
    return metric;
  }
  return key.replace(/^metadata\./, '');
}

export function select(name: string, items: readonly (readonly [string, string])[], value: string) {
  const control = el('select');
  control.setAttribute('aria-label', name);
  for (const [key, text] of items) control.add(new Option(text, key, false, key === value));
  return control;
}

function choices(runs: RunSummary[], keys: string[], chosen: string[], limit: number) {
  const area = el('div', 'choices');
  const selected = [...chosen];
  for (const key of new Set([...chosen, ...keys])) {
    const check = el('input');
    check.type = 'checkbox';
    check.checked = selected.includes(key);
    check.onchange = () => {
      if (!check.checked) selected.splice(selected.indexOf(key), 1);
      else if (selected.length < limit) selected.push(key);
      else check.checked = false;
    };
    area.append(el('label', '', check, label(key, runs)));
  }
  return { area, selected };
}

export function editor(
  runs: RunSummary[],
  view: View,
  save: boolean,
  apply: (next: View, save: boolean) => Promise<void>,
  close: () => void,
) {
  const keys = fields(runs);
  const pairs = keys.map(key => [key, label(key, runs)] as const);
  const available = keys.filter(
    key => key.startsWith('metadata.') || ['workflow', 'profile', 'revision'].includes(key),
  );
  const groups = choices(runs, available, view.groupBy, 6);
  const best = el('input');
  best.type = 'checkbox';
  best.checked = Boolean(view.bestPerTask);
  const allowRanking = () => {
    best.disabled = groups.selected.length === 0;
  };
  groups.area.addEventListener('change', allowRanking);
  allowRanking();
  const columns = choices(runs, keys, view.columns, 12);
  const compare = select(
    '比较字段',
    [['', '不比较'], ...available.map(key => [key, label(key, runs)] as const)],
    view.compareBy ?? '',
  );
  const metric = select(
    '图表指标',
    [
      ['', '不显示图表'],
      ...pairs.filter(
        ([key]) => key.startsWith('metrics.') || key === 'score' || key === 'usage.rounds',
      ),
    ],
    view.chart?.metric ?? '',
  );
  const type = select(
    '图表样式',
    [
      ['bar', '条形'],
      ['dot', '圆点'],
    ],
    view.chart?.type ?? 'bar',
  );
  const order = select('排序字段', pairs, view.sort?.field ?? 'updated');
  const direction = select(
    '排序方向',
    [
      ['asc', '升序'],
      ['desc', '降序'],
    ],
    view.sort?.direction ?? 'desc',
  );
  const filter = select('筛选字段', [['', '不增加条件'], ...pairs], '');
  const criterion = el('select');
  criterion.setAttribute('aria-label', '筛选值');
  const values: Scalar[] = [];
  function populate() {
    const distinct = new Set(
      runs.map(run => field(run, filter.value)).filter(value => value !== null),
    );
    values.splice(0, values.length, ...distinct);
    criterion.replaceChildren(
      ...values.map((value, index) => new Option(String(value), String(index))),
    );
    criterion.disabled = !filter.value || !values.length;
    criterion.hidden = criterion.disabled;
  }
  populate();
  filter.onchange = populate;
  const conditions = { ...view.filters };
  const selected = el('div', 'choices');
  for (const [key, value] of Object.entries(conditions)) {
    const chip = button(
      `移除 ${label(key, runs)} = ${value}`,
      () => {
        delete conditions[key];
        chip.remove();
      },
      'plain',
      'close',
    );
    selected.append(chip);
  }
  const name = el('input', 'view-title');
  name.value = `${view.title} 副本`.slice(0, 72);
  name.maxLength = 72;
  name.setAttribute('aria-label', '副本名称');
  const feedback = el('p', 'form-error');
  feedback.setAttribute('role', 'alert');
  const preview = button('应用', () => void commit(false), 'button primary');
  const persist = button('保存为个人视图', () => void commit(true));
  async function commit(personal: boolean) {
    if (!columns.selected.length || (personal && !name.value.trim())) {
      feedback.textContent = '请选择至少一列，保存时需填写视图名称。';
      return;
    }
    const { compareBy: _variant, chart: _chart, bestPerTask: _best, ...base } = view;
    const filters = { ...conditions };
    const value = values[Number(criterion.value)];
    if (filter.value && value !== undefined) filters[filter.value] = value;
    const next: View = {
      ...base,
      title: personal ? name.value.trim() : view.title,
      columns: columns.selected,
      sort: { field: order.value, direction: direction.value === 'asc' ? 'asc' : 'desc' },
      groupBy: groups.selected,
      ...(best.checked && groups.selected.length ? { bestPerTask: true } : {}),
      filters,
      ...(compare.value ? { compareBy: compare.value } : {}),
      ...(metric.value
        ? { chart: { metric: metric.value, type: type.value === 'dot' ? 'dot' : 'bar' } }
        : {}),
    };
    preview.disabled = true;
    persist.disabled = true;
    try {
      await apply(next, personal);
    } catch {
      feedback.textContent = '未能保存，请检查权限后重试。';
    } finally {
      preview.disabled = false;
      persist.disabled = false;
    }
  }
  return el(
    'section',
    'view-editor',
    el('h2', '', '调整视图'),
    el('div', 'view-row', el('strong', '', '任务标识'), groups.area),
    el(
      'div',
      'view-row',
      el('strong', '', '多次交付'),
      el(
        'div',
        'choices',
        el('label', '', best, '每项优先展示最佳结果，仅合并输入和评测相同的成绩'),
      ),
    ),
    el('div', 'view-row', el('strong', '', '显示列'), columns.area),
    el(
      'div',
      'view-row',
      el('strong', '', '对比与图表'),
      el('div', 'choices', compare, metric, type),
    ),
    el(
      'div',
      'view-row',
      el('strong', '', '筛选条件'),
      el('div', 'choices', filter, criterion, selected),
    ),
    el('div', 'view-row', el('strong', '', '排序方式'), el('div', 'choices', order, direction)),
    save && el('div', 'view-row', el('strong', '', '副本名称'), name),
    el('div', 'view-actions', feedback, button('取消', close, 'plain'), save && persist, preview),
  );
}
