import type { FeedbackChange, Learning, LearningPage } from '../../improvement/memory.js';
import type { Dashboard } from '../contracts.js';
import { sourceLabel, uncertainty } from './approval.js';
import { dismiss, show } from './dialogs.js';
import { button, el, empty, fold, icon, link, writeButton } from './elements.js';
import { number, steps, title } from './language.js';
import { type ReleaseActions, releasePage } from './releases.js';
import { displayName } from './results.js';
import { select } from './view-editor.js';

type Change = (change: FeedbackChange) => void;
type RecordRow = LearningPage['records'][number];

function edit(page: LearningPage, item: RecordRow, action: FeedbackChange['action'], save: Change) {
  const correcting = action === 'correct';
  const input = el('textarea');
  input.rows = correcting ? 4 : 2;
  const limit = correcting ? 4096 : 512;
  const error = el('p', 'form-error');
  const confirm = button(
    correcting ? '保存纠正' : '确认撤回',
    () => {
      const text = input.value.trim();
      if (!text || new TextEncoder().encode(text).length > limit) {
        error.textContent = text ? `内容超过 ${limit} 字节，请缩短后重试。` : '请先填写内容。';
        input.focus();
        return;
      }
      dismiss();
      save({ action, text, id: item.id, scope: page.scope.id });
    },
    correcting ? 'button primary' : 'button danger',
  );
  const panel = el(
    'div',
    'suggestion-form',
    el('p', '', item.summary),
    el('label', '', correcting ? '正确的经验和适用条件' : '撤回原因', input),
    el(
      'p',
      'muted',
      correcting
        ? '原记录将退出后续检索。新记录标为人工纠正，不能替代验证结果。'
        : '后续运行将不再选取这条经验，已启动的任务和已发布的版本保持不变。',
    ),
    page.scope.external &&
      el(
        'p',
        'warning',
        correcting
          ? '纠正内容将按工作区设置同步到外部服务，请勿填写敏感信息。'
          : '撤回只影响本机检索，外部服务已有的记录仍会保留。',
      ),
    error,
  );
  show(
    correcting ? '纠正经验' : '撤回经验',
    panel,
    el('div', 'dialog-actions', button('取消', dismiss), confirm),
  );
  input.focus();
}

function originLink(data: Dashboard, id?: string) {
  const run = id ? data.runs.find(row => row.id === id) : undefined;
  return run
    ? link(
        `run/${run.id}`,
        'text-link source-run',
        displayName(data, run) ?? title(run),
        icon('arrow', 15),
      )
    : undefined;
}

const kinds = { fact: '验证记录', correction: '人工纠正', suggestion: '模型建议' };
function frozenCatalog(data: Dashboard, history: NonNullable<LearningPage['history']>) {
  const panel = el(
    'section',
    'experience-section',
    el('h2', '', '启动时可查的经验'),
    el(
      'p',
      'muted',
      '本次运行使用固定快照。读取详情只表示助手拿到了内容，无法据此判断采纳或收益。',
    ),
    history.partial && el('p', 'warning', '读取记录不完整，以下仅统计可核对的部分。'),
  );
  if (!history.entries.length) panel.append(el('p', 'quiet-row', '启动时没有选中经验。'));
  for (const item of history.entries) {
    const first = item.sources[0];
    const context = first && sourceLabel(item.summary, first.summary);
    const header = el(
      'span',
      'round-heading',
      el('span', 'muted', kinds[item.kind]),
      el('strong', 'grow', first && context !== '来源' ? first.summary : item.summary),
      el(
        'span',
        item.reads ? 'round-win' : 'muted',
        item.reads ? `读取 ${item.reads} 次` : history.partial ? '读取情况未知' : '未见读取记录',
      ),
    );
    const details = fold(
      header,
      `entry-${item.id}`,
      el('p', 'suggestion-text', item.text),
      item.uncertainty && el('p', 'warning', `不确定性${uncertainty[item.uncertainty]}`),
      item.suggestion &&
        el(
          'div',
          'advice',
          el('h3', '', `模型建议 · 不确定性${uncertainty[item.suggestion.uncertainty]}`),
          el('p', 'suggestion-text', item.suggestion.text),
        ),
    );
    for (const source of item.sources)
      details.append(
        el(
          'p',
          'source-note',
          sourceLabel(item.summary, source.summary),
          ' · ',
          originLink(data, source.origin) ?? source.summary,
        ),
      );
    panel.append(details);
  }
  return panel;
}

function feedback(data: Dashboard, page: LearningPage, item: RecordRow, save: Change) {
  const metric = item.measurement;
  const run = data.runs.find(run => run.id === item.origin);
  const metricName = metric && (run?.labels?.[metric.metric]?.label ?? metric.metric);
  const measure = metric?.value === undefined ? '' : ` · ${metricName} ${number(metric.value)}`;
  const result = metric
    ? `${metric.hardPassed ? '验证通过' : '未通过验证'}${measure}`
    : item.summary;
  const strategies = item.strategies?.map(
    strategy => run?.labels?.[`adf.strategy.${strategy}`]?.label ?? strategy,
  );
  const writable = data.grants.feedback && data.access === 'write';
  const controls = el(
    'div',
    'inline',
    originLink(data, item.origin),
    item.pending && el('span', 'warning', '同步待确认'),
  );
  if (writable)
    controls.append(
      writeButton('纠正', () => edit(page, item, 'correct', save), 'plain'),
      writeButton('撤回', () => edit(page, item, 'retract', save), 'plain destructive'),
    );
  return el(
    'article',
    'feedback-row',
    el(
      'div',
      'feedback-intro',
      el(
        'div',
        'inline',
        el('span', 'muted', kinds[item.kind]),
        metric && el('span', metric.hardPassed ? 'outcome-good' : 'outcome-bad', result),
      ),
      el('h3', '', metric && strategies?.length ? strategies.join(' · ') : item.summary),
      item.previous && el('p', 'muted', '原记录 · ', item.previous),
      fold(
        '查看依据',
        `feedback-${item.id}`,
        el('p', 'suggestion-text', item.fact),
        el('p', 'source-note', '记录指纹 · ', el('code', '', item.reportDigest)),
      ),
    ),
    controls,
  );
}

function path(page: LearningPage, offset = 0) {
  return `learning/${page.scope.id}/${page.history?.run ?? 'all'}/${offset}`;
}

export function learningPage(
  data: Dashboard,
  view: Learning,
  save: Change,
  actions: ReleaseActions,
) {
  if (!('scope' in view)) {
    return view.missing || view.unavailable
      ? empty(
          '无法读取这组经验',
          '工作流配置可能已更改，请核对本机登记的角色。',
          link('learning', 'button', '查看其他经验'),
        )
      : empty('尚未启用经验', '为工作流中的角色配置经验主题，并在本机策略中指定项目库。');
  }
  const { scope, offset, total, pageSize, history } = view;
  const options = view.options.map(
    source =>
      [
        source.id,
        `${source.title} · ${steps[source.role as keyof typeof steps] ?? source.role}`,
      ] as const,
  );
  const selection = location.hash.split('/')[3];
  const tab =
    view.releases && (selection === 'reviews' || selection === 'versions') ? selection : 'all';
  const choose = select('工作流和角色', options, scope.id);
  choose.onchange = () => {
    location.hash = `/learning/${choose.value}/${history?.run ?? tab}`;
  };
  const intro = el(
    'header',
    'result-heading',
    el(
      'div',
      'grow',
      el('h1', '', history ? '经验追溯' : '持续改进'),
      el(
        'p',
        'muted',
        history && originLink(data, history.run),
        history && ' · ',
        scope.topics.join(' · '),
      ),
    ),
    el(
      'div',
      'view-actions',
      history && link(`learning/${scope.id}`, 'button small', '全部经验'),
      choose,
    ),
  );
  const page = el('div', 'learning', intro);
  if (view.unavailable)
    page.append(el('p', 'warning', `${view.unavailable} 个工作流的配置暂时无法核实。`));
  if (history) page.append(frozenCatalog(data, history));
  if (view.releases) {
    const log = view.releases;
    const ready = log.proposals.filter(
      row => row.review?.accepted && !row.published && !row.stale,
    ).length;
    const tabs = el('nav', 'result-tabs release-tabs');
    tabs.setAttribute('aria-label', '改进步骤');
    for (const [value, name] of [
      ['all', '经验'],
      ['reviews', ready ? `验证 · ${ready} 待发布` : '验证'],
      ['versions', '版本'],
    ] as const) {
      const anchor = link(`learning/${scope.id}/${value}`, 'mode', name);
      if (tab === value) anchor.setAttribute('aria-current', 'page');
      tabs.append(anchor);
    }
    page.append(tabs);
    if (tab !== 'all') {
      page.append(releasePage(data, scope.id, log, actions, tab === 'versions'));
      return page;
    }
  }
  const panel = el(
    'section',
    'experience-section',
    el(
      'h2',
      '',
      history ? '本次产生的有效反馈' : '有效经验',
      el('span', 'muted', ` · ${total} 条`),
    ),
    el(
      'p',
      'muted',
      history
        ? '仅列出至今仍有效的记录。纠正内容在全部经验中查看。'
        : '后续运行会按相关性选取。测量结果属于完整方案，单项策略的收益需要独立验证。',
    ),
  );
  for (const item of view.records) panel.append(feedback(data, view, item, save));
  if (!view.records.length)
    panel.append(el('p', 'quiet-row', offset ? '这一页已没有记录。' : '暂无有效反馈。'));
  if (offset || total > pageSize) {
    const pages = el(
      'div',
      'result-pages',
      offset > 0 && link(path(view, Math.max(0, offset - pageSize)), 'button small', '上一页'),
      el('span', '', `第 ${1 + Math.floor(offset / pageSize)} 页`),
      offset + pageSize < total && link(path(view, offset + pageSize), 'button small', '下一页'),
    );
    panel.append(pages);
  }
  page.append(panel);
  return page;
}
