import type { Analysis } from '../../analysis/ability.js';
import { group, type Scalar, type View } from '../../analysis/model.js';
import type { RunSummary } from '../contracts.js';
import { button, el, fact, fold, heading, link } from './elements.js';
import { averageChange, measure, percent } from './language.js';
import { fromHere } from './routes.js';
import { select } from './view-editor.js';

type Group = Analysis['groups'][number];
function variant(key: Group['variant']) {
  if (key === null) return '全部任务';
  const name = String(key);
  return /^[a-f0-9]{64}$/.test(name) ? name.slice(0, 10) : name;
}

function distribution(groups: Group[]) {
  const table = el('table', 'rate-table');
  table.append(
    el(
      'thead',
      '',
      el(
        'tr',
        '',
        el('th', '', '首次运行'),
        ...groups.map(group => el('th', '', variant(group.variant))),
      ),
    ),
  );
  const body = el('tbody');
  for (const [name, key] of [
    ['自主交付', 'autonomous'],
    ['最终交付', 'delivered'],
    ['人工介入', 'guided'],
  ] as const) {
    const row = el('tr', '', el('th', '', name));
    for (const group of groups) {
      const count = group[key];
      const total = group.completed;
      const meter = el('progress');
      meter.max = total || 1;
      meter.value = count;
      meter.setAttribute('aria-label', name);
      row.append(
        el(
          'td',
          '',
          total
            ? el(
                'div',
                'analysis-rate',
                el('strong', '', percent.format(count / total)),
                el('small', 'muted', `${count}/${total}`),
                meter,
              )
            : '—',
        ),
      );
    }
    body.append(row);
  }
  table.append(body);
  return table;
}
function cost(group: Group) {
  const block = el('section', 'analysis-cost', el('h3', '', variant(group.variant)));
  for (const [name, usage] of [
    ['首次运行', group.first],
    ['独立重试', group.retries],
    ['追加探索', group.branches],
  ] as const) {
    if (!usage.runs) continue;
    const { runs, rounds, agents, processes, unknown } = usage;
    block.append(
      fact(
        `${name} · ${runs} 次`,
        [
          `${rounds} 轮`,
          `${processes} 次进程启动`,
          agents ? `含 ${agents} 次助手调用` : '',
          unknown ? `${unknown} 次用量缺失` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
  }
  return block;
}

type Comparison = NonNullable<Analysis['comparison']>;
function differenceLabel(sample: Comparison['samples'][number]) {
  const names = {
    input: '任务输入',
    setup: '评测或执行配置',
    policy: '工作区策略',
    runners: '运行工具',
    memory: '可查经验',
    objective: '目标指标或方向',
  };
  return sample.differences?.map(key => names[key]).join('、');
}

function commonDifference(result: Comparison) {
  const excluded = result.samples.filter(item => item.status === 'different');
  const names = new Set(excluded.map(differenceLabel));
  if (excluded.length === result.excluded.different && names.size === 1)
    return differenceLabel(excluded[0]!);
}

function pairedRows(result: Comparison, view: View, runs: RunSummary[]) {
  const byId = new Map(runs.map(run => [run.id, run]));
  const labels = {
    paired: '已配对',
    different: '条件不同',
    unfinished: '未结束',
    unverified: '未核实',
    missing: '缺一组',
  };
  const mixed =
    new Set(result.samples?.map(sample => sample.status)).size > 1 ||
    Boolean(result.excluded.different && !commonDifference(result));
  const body = el('tbody');
  function cell(side: Comparison['samples'][number]['baseline'], run: RunSummary) {
    const label = side.score === undefined ? '查看运行' : measure(run, side.score);
    const anchor = link(fromHere(`results/${side.id}`), 'text-link', label);
    anchor.id = `sample-${side.id}`;
    if (side.score !== undefined) anchor.title = String(side.score);
    return el('td', '', anchor);
  }
  for (const sample of result.samples ?? []) {
    const left = byId.get(sample.baseline.id);
    const right = byId.get(sample.proposed.id);
    if (!left || !right) continue;
    const name = group(left, view.groupBy)?.join(' / ') ?? left.title;
    const difference = differenceLabel(sample);
    body.append(
      el(
        'tr',
        '',
        el(
          'th',
          '',
          name,
          mixed && el('small', '', difference ? `${difference}不同` : labels[sample.status]),
        ),
        cell(sample.baseline, left),
        cell(sample.proposed, right),
      ),
    );
  }
  if (!body.childElementCount) return;
  const columns = ['任务', variant(result.baseline.variant), variant(result.proposed.variant)];
  const table = el(
    'table',
    'rate-table pair-details',
    el('thead', '', el('tr', '', ...columns.map(name => el('th', '', name)))),
    body,
  );
  table.setAttribute('aria-label', '首次运行成绩');
  return el('div', '', table, el('p', 'muted', '点开成绩查看原运行。最多展示 40 对。'));
}

function compare(
  report: Analysis,
  view: View,
  runs: RunSummary[],
  apply: (pair: Scalar[]) => void,
) {
  const result = report.comparison!;
  const { baseline, proposed, paired, measured, meanGain, excluded } = result;
  const options = report.groups.map(
    group => [JSON.stringify(group.variant), variant(group.variant)] as const,
  );
  const left = select('基准组', options, JSON.stringify(baseline.variant));
  const right = select('对照组', options, JSON.stringify(proposed.variant));
  function change(changed: HTMLSelectElement) {
    if (left.value === right.value) {
      if (changed === left) right.value = JSON.stringify(baseline.variant);
      else left.value = JSON.stringify(proposed.variant);
    }
    apply([JSON.parse(left.value), JSON.parse(right.value)]);
  }
  left.id = 'baseline-group';
  right.id = 'proposed-group';
  left.onchange = () => change(left);
  right.onchange = () => change(right);
  const swap = button(
    '互换',
    () => apply([proposed.variant!, baseline.variant!]),
    'plain',
    'compare',
  );
  swap.id = 'swap-groups';
  swap.setAttribute('aria-label', '互换基准组与对照组');
  const summary = el(
    'div',
    'analysis-summary',
    el(
      'strong',
      '',
      paired ? `${paired} 项任务可比` : result.samples?.length ? '首次运行成绩' : '暂无可比结果',
    ),
  );
  if (meanGain !== null)
    summary.append(
      el('span', '', `自主成绩${averageChange(meanGain)}`, ` · ${measured} 项有测量值`),
    );
  const difference = commonDifference(result);
  const excludedText = [
    excluded.different && `${excluded.different} 项任务的${difference ?? '运行条件'}不同`,
    excluded.missing && `${excluded.missing} 项缺一组`,
    excluded.unfinished && `${excluded.unfinished} 项未结束`,
    excluded.unverified && `${excluded.unverified} 项无法核实`,
  ].filter(Boolean);
  return el(
    'div',
    '',
    el(
      'div',
      'pair-choices',
      el('label', '', '基准组', left),
      swap,
      el('label', '', '对照组', right),
    ),
    summary,
    paired > 0 && distribution([baseline, proposed]),
    excludedText.length > 0 &&
      el(
        'p',
        'muted',
        excludedText.join(' · '),
        excluded.different ? '。成绩供参考，不计入组间收益。' : '。',
      ),
    pairedRows(result, view, runs),
  );
}

export function analysis(
  view: View,
  runs: RunSummary[],
  report: Analysis | undefined,
  apply: (pair?: Scalar[]) => void,
) {
  const title = heading('自主表现');
  if (!report)
    return el(
      'div',
      'analysis-content',
      title,
      el('p', '', '无法对比当前分组。请检查视图的分组和比较字段。'),
      button('重新分析', () => apply(), 'button', 'refresh'),
    );
  const { groups, unidentified } = report;
  const body = el(
    'div',
    'analysis-content',
    title,
    el('p', 'muted', `${view.title} · 按整个视图统计首次运行，包含失败、被拒绝和已停止的任务。`),
  );
  if (report.comparison) body.append(compare(report, view, runs, apply));
  else if (groups.length) body.append(distribution(groups));
  else body.append(el('p', '', '暂无可分析的任务。请检查视图中的分组和筛选字段。'));
  if (unidentified)
    body.append(el('p', 'muted', `${unidentified} 次运行缺少任务标识或组别，未纳入分析。`));
  for (const group of groups) {
    if (!group.unfinished && !group.unverified) continue;
    body.append(
      el(
        'p',
        'muted',
        variant(group.variant) +
          ' · ' +
          [
            group.unfinished && `${group.unfinished} 项未结束`,
            group.unverified && `${group.unverified} 项无法核实`,
          ]
            .filter(Boolean)
            .join('，') +
          '，不计入比例。',
      ),
    );
  }
  if (report.comparison)
    body.append(
      fold('各组全部首次运行', 'all-groups', ...groups.map(group => distribution([group]))),
    );
  if (groups.length) body.append(fold('执行成本与追加探索', 'analysis-usage', ...groups.map(cost)));
  body.append(
    fold(
      '怎样计算',
      'analysis-rules',
      el('p', '', '只使用视图中的任务字段筛选。搜索词、状态和成绩筛选不会隐藏首次失败。'),
      el('p', '', '在首次收到人工建议前已取得合格结果，计为自主交付。介入率只统计已送达的建议。'),
      el(
        'p',
        '',
        '配对要求输入、评测、预算、执行环境和记忆条件一致。收益按指标方向计算，仅统计双方有自主成绩且基准非零的配对。日常统计仅供分析。',
      ),
    ),
  );
  return body;
}
