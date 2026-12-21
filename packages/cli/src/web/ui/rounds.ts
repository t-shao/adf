import type { RoundEvidence, RunDetail } from '../contracts.js';
import type { Operations } from './detail.js';
import { show } from './dialogs.js';
import { button, el, fold } from './elements.js';
import { measure, number } from './language.js';

const verdict = {
  passed: '已通过',
  failed: '未通过',
  aborted: '验证中止',
  invalid: '缺少有效指标',
};

function record(
  run: RunDetail,
  item: RoundEvidence,
  previous: RoundEvidence | undefined,
  best: boolean,
  ops: Operations,
) {
  const { round, metrics, strategy, candidate, baseline, report, attachment } = item;
  const metric = run.objective?.metric;
  const score = metric && metrics?.[metric];
  const label = `第 ${round} 轮`;
  const heading = el(
    'span',
    'round-heading',
    el('strong', '', label),
    el('span', item.verdict === 'passed' ? 'success' : 'warning', verdict[item.verdict]),
    best && el('span', 'round-win', run.outputs.length ? '已交付' : '当前最佳'),
    typeof score === 'number' && el('strong', 'round-score', measure(run, score)),
  );
  const tools = el('div', 'inline round-actions');
  if (baseline)
    tools.append(
      button(
        '对比基线',
        () => ops.diff(baseline, candidate, `基线与${label}`),
        'button small',
        'code',
      ),
    );
  if (previous && previous.candidate !== baseline)
    tools.append(
      button(
        '对比上轮',
        () => ops.diff(previous.candidate, candidate, `第 ${previous.round} 轮与${label}`),
        'button small',
      ),
    );
  const preview = (digest: string, name: string) =>
    button(name, () => ops.preview({ digest, kind: 'result' }, label + name), 'plain');
  tools.append(preview(candidate, '查看方案'));
  if (report) tools.append(preview(report, '评测原文'));
  if (attachment) tools.append(preview(attachment, '验证明细'));
  if (run.explore)
    tools.append(
      button('从这里探索', () => ops.explore(item), 'button small explore-button', 'plus'),
    );
  const values = el('dl', 'round-values');
  for (const [name, reading] of Object.entries(metrics ?? {})) {
    if (name === metric) continue;
    const field = run.labels?.[name];
    values.append(
      el(
        'div',
        '',
        el('dt', 'muted', field?.label ?? name),
        el('dd', '', number(reading), field?.unit),
      ),
    );
  }
  const row = fold(
    heading,
    `evidence-${round}`,
    strategy &&
      el(
        'p',
        'strategy',
        el('span', 'muted', strategy.source === 'agent' ? '助手自述' : '流程记录'),
        strategy.text,
      ),
    values.childElementCount ? values : undefined,
    tools,
  );
  row.open = best;
  return row;
}

export function roundHistory(run: RunDetail, ops: Operations) {
  const rounds = run.history?.rounds;
  if (!rounds?.length) return;
  const best = rounds.findLast(item => item.selected);
  const panel = el(
    'section',
    'round-evidence',
    el('div', 'section-heading', el('h2', '', '每轮方案'), el('small', 'muted', '按验证顺序')),
  );
  rounds.forEach((item, index) => {
    const final =
      best === item &&
      (!run.outputs.length || run.outputs.some(output => output.digest === item.candidate));
    const row = record(run, item, rounds[index - 1], final, ops);
    if (!best && index === rounds.length - 1) row.open = true;
    panel.append(row);
  });
  return panel;
}

type Edit = { kind: 'same' | 'insert' | 'remove'; text: string };

/** Bounded LCS for local previews. Preserve whitespace and the last newline. */
export function changes(before: string, after: string): Edit[] | undefined {
  if (before.length + after.length > 128 * 1024) return;
  const left = before.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const right = after.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  if (left.length + right.length > 2400 || left.length * right.length > 500000) return;
  const width = right.length + 1;
  const costs = new Uint16Array((left.length + 1) * width);
  for (let row = left.length - 1; row >= 0; row--) {
    for (let col = right.length - 1; col >= 0; col--) {
      const index = row * width + col;
      costs[index] =
        left[row] === right[col]
          ? 1 + costs[index + width + 1]!
          : Math.max(costs[index + width]!, costs[index + 1]!);
    }
  }
  const edits: Edit[] = [];
  let row = 0;
  let col = 0;
  while (row < left.length || col < right.length) {
    const index = row * width + col;
    if (left[row] === right[col]) {
      edits.push({ kind: 'same', text: left[row++]! });
      col++;
    } else if (
      col === right.length ||
      (row < left.length && costs[index + width]! >= costs[index + 1]!)
    ) {
      edits.push({ kind: 'remove', text: left[row++]! });
    } else edits.push({ kind: 'insert', text: right[col++]! });
  }
  return edits;
}

export function changeContent(before: string | undefined, after: string | undefined) {
  const edits = before !== undefined && after !== undefined ? changes(before, after) : undefined;
  const content = el('div', 'diff');
  if (!edits) content.append(el('p', 'muted', '文件较大或包含非文本内容，无法在线对比。'));
  else if (before === after) content.append(el('p', 'muted', '两个文件完全相同。'));
  else {
    const added = edits.filter(item => item.kind === 'insert').length;
    const removed = edits.filter(item => item.kind === 'remove').length;
    const view = el('pre', 'diff-lines');
    view.tabIndex = 0;
    const signs = { insert: '+ ', remove: '− ', same: '  ' };
    const showEnding = before?.endsWith('\n') !== after?.endsWith('\n');
    for (const { kind, text } of edits) {
      const line = text.endsWith('\n')
        ? text.slice(0, -1)
        : showEnding
          ? `${text}  ⟵ 无换行`
          : text;
      view.append(el('span', kind, signs[kind], line.replace(/\r$/u, '␍')));
    }
    content.append(
      el(
        'p',
        'inline',
        el('span', 'success', `新增 ${added} 行`),
        el('span', 'danger', `删除 ${removed} 行`),
      ),
      view,
    );
  }
  return content;
}

export function showChanges(
  title: string,
  before: string | undefined,
  after: string | undefined,
  download: () => void,
) {
  show(
    title,
    changeContent(before, after),
    el('div', 'dialog-actions', button('下载方案', download, 'button primary', 'download')),
  ).classList.add('wide');
}
