import type { Analysis } from '../../analysis/ability.js';
import type { Scalar, View } from '../../analysis/model.js';
import { explain, RequestError } from './client.js';
import { show } from './dialogs.js';
import { button, el, fact, fold } from './elements.js';
import { select } from './view-editor.js';

type Group = Analysis['groups'][number];
export type Analyze = (view: View, pair?: Scalar[]) => Promise<Analysis>;
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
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

function compare(report: Analysis, apply: (pair: Scalar[]) => void) {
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
  left.onchange = () => change(left);
  right.onchange = () => change(right);
  const swap = button(
    '互换',
    () => apply([proposed.variant!, baseline.variant!]),
    'plain',
    'compare',
  );
  const summary = el(
    'div',
    'analysis-summary',
    el('strong', '', paired ? `${paired} 项任务可比` : '暂无可比结果'),
  );
  if (meanGain !== null)
    summary.append(
      el(
        'span',
        '',
        meanGain === 0
          ? '自主成绩持平'
          : `自主成绩平均${meanGain > 0 ? '改善' : '下降'} ${percent.format(Math.abs(meanGain))}`,
        ` · ${measured} 项有测量值`,
      ),
    );
  const excludedText = [
    excluded.different && `${excluded.different} 项条件不同`,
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
    excludedText.length > 0 && el('p', 'muted', excludedText.join(' · ')),
  );
}

export function analysis(view: View, read: Analyze) {
  const area = el('div', 'analysis-content');
  area.setAttribute('aria-live', 'polite');
  const dialog = show('自主表现', area);
  dialog.classList.add('wide');
  async function load(pair?: Scalar[]) {
    area.replaceChildren(el('p', 'muted', '正在核对首次运行和交付记录…'));
    try {
      const report = await read(view, pair);
      if (!dialog.isConnected) return;
      const { groups, unidentified } = report;
      const body = el(
        'div',
        'analysis-content',
        el(
          'p',
          'muted',
          `${view.title} · 按任务和组别取首次运行，包含失败、被拒绝和已停止的任务。`,
        ),
      );
      if (report.comparison) body.append(compare(report, next => void load(next)));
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
            `${variant(group.variant)} 有 ${group.unfinished} 项未结束，${group.unverified} 项无法核实，均未计入比例。`,
          ),
        );
      }
      if (report.comparison)
        body.append(
          fold('各组全部首次运行', 'all-groups', ...groups.map(group => distribution([group]))),
        );
      if (groups.length)
        body.append(fold('执行成本与追加探索', 'analysis-usage', ...groups.map(cost)));
      body.append(
        fold(
          '怎样计算',
          'analysis-rules',
          el('p', '', '只使用视图中的任务字段筛选。搜索词、状态和成绩筛选不会隐藏首次失败。'),
          el(
            'p',
            '',
            '在首次收到人工建议前已取得合格结果，计为自主交付。介入率只统计已送达的建议。',
          ),
          el(
            'p',
            '',
            '配对要求输入、评测、预算、执行环境和记忆条件一致。收益按指标方向计算，仅统计双方有自主成绩且基准非零的配对。日常统计仅供分析。',
          ),
        ),
      );
      area.replaceChildren(body);
    } catch (error) {
      const text =
        error instanceof RequestError && error.status === 400
          ? '请用稳定字段分组，并选择不同的比较字段。'
          : explain(error, 'read');
      area.replaceChildren(
        el('p', '', text),
        button('重新分析', () => void load(), 'button', 'refresh'),
      );
    }
  }
  void load();
}
