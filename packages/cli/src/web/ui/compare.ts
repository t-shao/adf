import { metricUnit } from '../../analysis/model.js';
import type { Comparison, Dashboard, RunSummary } from '../contracts.js';
import { badge, el, empty, fold, heading, icon, iconButton, link, svg } from './elements.js';
import { changeInScore, goal, measure, metricName, phaseName, time, title } from './language.js';
import { relationLabel, runNumbers, sourceOf } from './lineage.js';
import { displayName } from './results.js';
import { fromHere, via } from './routes.js';
import { comparisonTrend } from './visuals.js';

function readable(run: RunSummary) {
  return run.phase !== 'unavailable' && run.phase !== 'starting';
}

/** Preserve explicit choices. Never use score or the size of the delta to choose a baseline. */
export function pair(runs: RunSummary[], current?: string, reference?: string) {
  const available = runs.filter(readable);
  const recordings = available.filter(run => run.recording).length;
  const options = available.filter(
    run => (run.recording ? recordings : available.length - recordings) > 1,
  );
  const groups = new Map<string, RunSummary[]>();
  for (const run of options) {
    if (!run.comparisonGroup) continue;
    const group = groups.get(run.comparisonGroup) ?? [];
    group.push(run);
    groups.set(run.comparisonGroup, group);
  }
  const right = current
    ? options.find(run => run.id === current)
    : (Array.from(groups.values()).find(group => group.length > 1)?.[0] ?? options[0]);
  if (!right) return;
  const peers = right.comparisonGroup
    ? groups.get(right.comparisonGroup)?.filter(run => run !== right)
    : undefined;
  const others = options.filter(
    run => run !== right && Boolean(run.recording) === Boolean(right.recording),
  );
  const left = reference
    ? others.find(run => run.id === reference)
    : (peers?.find(run => run.profile !== right.profile || run.limit !== right.limit) ??
      peers?.[0] ??
      others.find(run => right.profile && run.profile === right.profile) ??
      others.find(run => run.workflow === right.workflow) ??
      others[0]);
  return left ? { left: left.id, right: right.id } : undefined;
}

export function insights({ left, right, delta, same, paired, trends, unmatched }: Comparison) {
  if (unmatched) return '样本或测量口径无法逐一匹配，仅并列展示。';
  if (paired) {
    const value = paired.ratio.toLocaleString('zh-CN', { maximumSignificantDigits: 5 });
    return `${paired.label} · 对照相对基准 ${value}×`;
  }
  if (left.recording) {
    if (trends) return '两条记录来自同一对照组，按轮次对齐。';
    if (left.workflow !== right.workflow) return '工作流不同，仅并列展示。';
    if (same.source === null) return '缺少对比条件，仅并列展示。';
    if (!same.source || !same.evaluator || !same.cohort)
      return '输入、评测或对照组不同，仅并列展示。';
    return '缺少可配对的完整观测，仅并列展示。';
  }
  const differences = [
    !same.source && '输入内容',
    !same.evaluator && '验证规则',
    left.workflow !== right.workflow && '工作流',
  ].filter(Boolean);
  if (differences.length) return `${differences.join('、')}不同，以下结果仅并列展示。`;
  if (left.reproducible === false || right.reproducible === false)
    return '有运行使用了未固定的外部引用，无法确认输入一致，仅并列展示。';
  if (!right.objective && !left.objective)
    return left.phase === right.phase
      ? `两次运行均为「${phaseName(right)}」。`
      : `基准运行${phaseName(left)}，对照运行${phaseName(right)}。`;
  if (
    left.objective?.metric !== right.objective?.metric ||
    left.objective?.direction !== right.objective?.direction
  )
    return '目标指标或优化方向不同，无法计算可比的差值。';
  if (metricUnit(left) !== metricUnit(right)) return '指标单位不同，仅并列展示两次运行的成绩。';
  if (delta === undefined) return '两次运行都交付有效成绩后，才能计算差值。';
  if (delta === 0) return `两次运行的${metricName(right)}相同。`;
  return `对照运行的${changeInScore(right, delta, left.score)}。`;
}

function scoreBars({ left, right, delta }: Comparison) {
  if (
    delta === undefined ||
    left.score === undefined ||
    right.score === undefined ||
    left.score < 0 ||
    right.score < 0 ||
    Math.max(left.score, right.score) === 0
  )
    return;
  const maximum = Math.max(left.score, right.score);
  const graphic = el('div', 'score-bars');
  graphic.setAttribute('role', 'img');
  graphic.setAttribute('aria-label', `基准运行 ${measure(left)}，对照运行 ${measure(right)}`);
  for (const run of [left, right]) {
    const chart = svg('svg', { width: '100%', height: 10 });
    chart.append(
      svg('rect', {
        width: `${(run.score! / maximum) * 100}%`,
        height: 10,
        rx: 3,
        fill: 'currentColor',
      }),
    );
    graphic.append(
      el('span', '', run === left ? '基准' : '对照'),
      chart,
      el('strong', '', measure(run)),
    );
  }
  return graphic;
}

function comparisonNames(data: Dashboard, result: Comparison, numbers: Map<string, number>) {
  const runs = [result.left, result.right];
  const titles = runs.map(run => displayName(data, run, false) ?? title(run));
  const prefix = `${titles[0]!.split(' · ')[0]} · `;
  const shared = titles.every(text => text.startsWith(prefix) && text.length > prefix.length);
  return runs.map((run, index) => {
    const text = titles[index]!;
    const short = shared ? text.slice(prefix.length) : text;
    const number = numbers.get(run.id);
    return number == null ? short : `#${number} ${short}`;
  });
}

function selector(
  data: Dashboard,
  run: RunSummary,
  peer: RunSummary,
  side: 'left' | 'right',
  numbers: Map<string, number>,
  change: (id: string) => void,
) {
  const select = el('select');
  select.id = `select-${side}`;
  const matched = el('optgroup');
  matched.label = peer.recording ? '同一对照组' : '相同输入和评测规则';
  const others = el('optgroup');
  others.label = '其他运行';
  for (const item of data.runs.filter(readable)) {
    if (item.id === peer.id || Boolean(item.recording) !== Boolean(peer.recording)) continue;
    const caption = `#${numbers.get(item.id)} · ${displayName(data, item, false) ?? title(item)}`;
    const group =
      peer.comparisonGroup && item.comparisonGroup === peer.comparisonGroup ? matched : others;
    group.append(new Option(caption, item.id));
  }
  if (matched.childElementCount) select.append(matched);
  if (others.childElementCount) select.append(others);
  select.value = run.id;
  select.onchange = () => change(select.value);
  const left = side === 'left';
  const label = el('label', 'muted', left ? '基准运行' : '对照运行');
  label.htmlFor = select.id;
  const open = link(
    fromHere(`run/${run.id}`),
    'text-link',
    left ? '查看基准' : '查看对照',
    icon('next', 14),
  );
  open.id = `open-${side}`;
  const relation = run.recording ? '外部只读' : (relationLabel(run) ?? '独立启动');
  const source = sourceOf(run);
  const parent = source && numbers.get(source);
  const hint = el(
    'small',
    'muted',
    parent && `来自 #${parent} · `,
    relation,
    '　',
    time(run.registered ?? run.updated, 'full'),
  );
  hint.id = `origin-${side}`;
  select.title = select.selectedOptions[0]?.text ?? '';
  select.setAttribute('aria-describedby', hint.id);
  return el('div', 'compare-selector', el('div', 'section-heading', label, hint, open), select);
}

function comparisonTable({ left, right }: Comparison) {
  const table = el('table', 'diff');
  table.append(
    el('tr', '', el('th', '', '运行记录'), el('th', '', '基准运行'), el('th', '', '对照运行')),
  );
  function row(label: string, describe: (run: RunSummary) => string | HTMLElement) {
    const header = el('th', '', label);
    header.scope = 'row';
    table.append(el('tr', '', header, el('td', '', describe(left)), el('td', '', describe(right))));
  }
  row('状态', badge);
  row('使用轮次', run =>
    run.iteration === undefined
      ? '—'
      : run.limit
        ? `${run.iteration} / ${run.limit}`
        : String(run.iteration),
  );
  if (left.recording?.note || right.recording?.note)
    row('记录摘要', run => run.recording?.note ?? '—');
  if (right.objective || left.objective) {
    row('目标', run => (run.objective ? `${metricName(run)}${goal(run)}` : '—'));
    row('交付成绩', run => (run.score === undefined ? '—' : measure(run)));
  }
  if (left.strategy || right.strategy) {
    row('方案摘要', run =>
      run.strategy
        ? el(
            'div',
            'compare-strategy',
            el('small', 'muted', run.strategySource === 'agent' ? '助手说明' : '流程记录'),
            run.strategy,
          )
        : '暂无记录',
    );
  }
  return table;
}

function conditions({ same, left }: Comparison) {
  const differences = fold('对比条件', 'compare-conditions');
  differences.classList.add('differences');
  const checks: Partial<Record<keyof typeof same, string>> = {
    source: '输入内容',
    evaluator: '验证规则',
    ...(left.recording
      ? { cohort: '对照组', definition: '工作流图' }
      : { definition: '工作流配置', memory: '经验快照', releases: '指令版本' }),
  };
  for (const name of Object.keys(checks) as (keyof typeof checks)[]) {
    const match = same[name];
    const label =
      match == null ? (left.recording ? '未提供' : '均未启用') : match ? '一致' : '不同';
    differences.append(
      el(
        'div',
        'facts',
        checks[name],
        el(
          'span',
          match === false ? 'warning' : 'muted',
          match === true && icon('check', 14),
          label,
        ),
      ),
    );
  }
  return differences;
}

export function comparePage(data: Dashboard, result?: Comparison, back?: string) {
  const page = el('div', 'compare-page', heading('运行对比'));
  if (!result) {
    if (pair(data.runs)) {
      page.append(
        empty(
          '选择的运行已不可用',
          '任务可能已移出工作区。请重新选择要对比的记录。',
          link(via('compare', back), 'button', '重新选择'),
        ),
      );
      return page;
    }
    page.append(
      empty(
        '还没有可对比的运行',
        '请在工作区运行或外部记录中选择同一来源的两条记录。',
        data.presets.length
          ? link('presets', 'button', '浏览预设')
          : link('overview', 'button', '查看运行'),
      ),
    );
    return page;
  }
  const { left, right } = result;
  const go = (first: string, second: string) => {
    location.hash = via(`/compare/${second}/${first}`, back);
  };
  const swap = iconButton('交换两次运行', 'compare', () => go(right.id, left.id));
  swap.id = 'swap';
  const numbers = runNumbers(data.runs);
  const names = comparisonNames(data, result, numbers);
  const selectors = el(
    'div',
    'compare-choices',
    selector(data, left, right, 'left', numbers, id => go(id, right.id)),
    swap,
    selector(data, right, left, 'right', numbers, id => go(left.id, id)),
  );
  const branch = right.origin?.parent === left.id || left.origin?.parent === right.id;
  const { paired } = result;
  const bars = scoreBars(result);
  const finding = el(
    'section',
    'compare-result',
    el('h2', 'summary-sentence', insights(result)),
    paired && bars && el('p', 'muted', metricName(right)),
    bars,
    el(
      'p',
      'muted',
      paired
        ? `对照改善 ${paired.better} 例 · 持平 ${paired.tied} 例 · 回退 ${paired.worse} 例。逐例比值取几何平均，大于 1 表示改善。`
        : left.recording
          ? '仅展示外部记录中的观测，不计入工作区交付成绩。'
          : branch
            ? '这里比较两次运行各自的最佳成绩。分支的探索起点可能是另一轮方案。'
            : '轮次、经验或运行环境都可能影响结果，无法仅凭这次对比确定原因。',
    ),
  );
  const trend = comparisonTrend(`${left.id}/${right.id}`, names, result.trends);
  page.append(
    selectors,
    el('div', 'comparison', finding),
    ...(trend ? [trend] : []),
    conditions(result),
    comparisonTable(result),
  );
  return page;
}
