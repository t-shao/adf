import type { RoundEvidence, RunDetail } from '../contracts.js';
import type { Operations } from './detail.js';
import { show } from './dialogs.js';
import { button, el, fold, writeButton } from './elements.js';
import { measure, number, selectedRound } from './language.js';

const verdict = {
  passed: '已通过',
  failed: '未通过',
  aborted: '验证中止',
  invalid: '缺少有效指标',
};

export function strategyNote(item: Pick<RoundEvidence, 'strategy'>) {
  const { strategy } = item;
  if (!strategy) return;
  return el(
    'p',
    'strategy',
    el('span', 'muted', strategy.source === 'agent' ? '助手提交的方案说明' : '流程记录'),
    strategy.text,
  );
}

function sessionDetails({ round, session }: RoundEvidence) {
  if (session === undefined) return;
  if (!session) return el('p', 'muted', '本轮会话记录不可用。');
  const panel = fold(`助手活动 · ${session.events.length} 条`, `activity-${round}`);
  if (session.partial) panel.append(el('p', 'muted', '只保留了部分活动。'));
  for (const event of session.events) {
    if (event.kind === 'message') {
      panel.append(el('p', 'suggestion-text', event.text));
    } else if (event.kind === 'command') {
      const result =
        event.exitCode === 0
          ? '成功'
          : event.exitCode === null
            ? '结果未知'
            : `退出码 ${event.exitCode}`;
      panel.append(el('p', 'muted', `运行命令 · ${result}`));
    } else {
      const action = event.kind === 'edit' ? '修改文件' : '调用工具';
      panel.append(el('p', 'muted', `${action} · ${event.succeeded ? '完成' : '未完成'}`));
    }
  }
  return panel;
}

function record(
  run: RunDetail,
  item: RoundEvidence,
  previous: RoundEvidence | undefined,
  best: boolean,
  ops: Operations,
) {
  const { round, metrics, candidate, baseline, report, attachment } = item;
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
      writeButton('从这里探索', () => ops.explore(item), 'button small explore-button', 'plus'),
    );
  const features: string[] = [];
  const values = el('dl', 'round-values');
  for (const [name, reading] of Object.entries(metrics ?? {})) {
    if (name === metric) continue;
    const field = run.labels?.[name];
    if (field?.label && reading === 1 && /^adf\.strategy\.[a-z][a-z0-9-]{0,47}$/.test(name)) {
      features.push(field.label);
      continue;
    }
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
    strategyNote(item),
    features.length > 0 &&
      el('p', 'round-features', el('span', 'muted', '评测识别的特征　'), features.join(' · ')),
    values.childElementCount ? values : undefined,
    sessionDetails(item),
    tools,
  );
  return row;
}

export function roundHistory(
  run: RunDetail,
  ops: Operations,
  summarized = false,
  select?: (round: number) => void,
) {
  const rounds = run.history?.rounds;
  if (!rounds?.length) return;
  const best = selectedRound(run);
  const panel = el(
    'section',
    'round-evidence',
    el(
      'div',
      'section-heading',
      el('h2', '', '每轮方案'),
      el('small', 'muted', run.explore ? '展开查看验证结果，或从该轮探索' : '展开查看验证结果'),
    ),
  );
  rounds.forEach((item, index) => {
    const row = record(run, item, rounds[index - 1], best === item, ops);
    row.open = !summarized && (best ? best === item : index === rounds.length - 1);
    // Native summary activation covers pointer and keyboard input. A toggle
    // event would also fire for default-open rows and restored scroll state.
    if (select)
      row.querySelector('summary')?.addEventListener('click', () => {
        if (!row.open) select(item.round);
      });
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

/** Keep two lines on either side of a change. Every omitted line remains available. */
export function diffContext(edits: Edit[]) {
  const visible: (Edit | { unchanged: Edit[] })[] = [];
  for (let index = 0; index < edits.length; ) {
    const item = edits[index]!;
    if (item.kind !== 'same') {
      visible.push(item);
      index++;
      continue;
    }
    const start = index;
    while (edits[index]?.kind === 'same') index++;
    const from = start === 0 ? start : start + 2;
    const to = index === edits.length ? index : index - 2;
    if (to - from < 4) visible.push(...edits.slice(start, index));
    else
      visible.push(
        ...edits.slice(start, from),
        { unchanged: edits.slice(from, to) },
        ...edits.slice(to, index),
      );
  }
  return visible;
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
    function renderLine({ kind, text }: Edit) {
      const line = text.endsWith('\n')
        ? text.slice(0, -1)
        : kind !== 'same'
          ? `${text}  ⟵ 无换行`
          : text;
      return el('span', kind, signs[kind], line.replace(/\r$/u, '␍'));
    }
    for (const item of diffContext(edits)) {
      if ('unchanged' in item) {
        const reveal = button(
          `展开 ${item.unchanged.length} 行未修改的内容`,
          () => {
            reveal.replaceWith(...item.unchanged.map(renderLine));
            view.focus({ preventScroll: true });
          },
          'diff-gap',
          'down',
        );
        view.append(reveal);
      } else view.append(renderLine(item));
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
