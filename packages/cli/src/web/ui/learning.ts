import type { FeedbackChange, Learning, LearningPage } from '../../improvement/memory.js';
import type { Dashboard } from '../contracts.js';
import { confirmText } from './dialogs.js';
import { el, empty, fold, icon, link, writeButton } from './elements.js';
import {
  frozenCatalog,
  insights,
  memoryHeading,
  originLink,
  readCount,
  resultLabel,
  sourceName,
  usage,
} from './experience.js';
import { number, steps } from './language.js';
import { feedbackSummary, materialName, scenarioLabel } from './memory-text.js';
import { type ReleaseActions, releasePage, reviewStatus } from './releases.js';
import { strategyNote } from './rounds.js';
import { isLibrary, returnPath, via } from './routes.js';
import { select } from './view-editor.js';

type Change = (change: FeedbackChange) => Promise<string | undefined>;
type RecordRow = LearningPage['records'][number];

function edit(
  page: LearningPage,
  item: RecordRow,
  action: FeedbackChange['action'],
  save: Change,
  summary: string,
) {
  const correcting = action === 'correct';
  const input = el('textarea');
  input.rows = correcting ? 4 : 2;
  const panel = el(
    'div',
    'suggestion-form',
    el('p', 'suggestion-text', summary),
    el('label', '', correcting ? '纠正内容和适用条件' : '撤回原因', input),
    el(
      'p',
      'muted',
      correcting
        ? '之后的任务可查到这条人工纠正。原记录和依赖它的归纳将退出检索，已有成绩不变。'
        : '接下来的任务将无法检索这条记录和基于它的归纳。已启动的任务和已发布的版本保持不变。',
    ),
    page.scope.external &&
      el(
        'p',
        'warning',
        correcting
          ? '纠正内容将按工作区设置同步到外部服务，请勿填写敏感信息。'
          : '撤回只影响本机检索，外部服务已有的记录仍会保留。',
      ),
  );
  confirmText(
    correcting ? '纠正记录' : '撤回记录',
    panel,
    input,
    {
      label: correcting ? '保存纠正' : '确认撤回',
      destructive: !correcting,
      maxBytes: correcting ? 4096 : 512,
    },
    text => save({ action, text, id: item.id, scope: page.scope.id }),
  );
}

type State = RecordRow['state'];

export function storageStatus(state: State, external: boolean) {
  const service = external ? 'Hindsight' : '外部服务';
  switch (state) {
    case 'local':
      return { label: '仅存本机', detail: '这条资料只在本机保留，ADF 不会自动补传。' };
    case 'queued':
      return {
        label: '尚未发送',
        detail: `还没有向${service}发出写入请求。若长期不变，请联系工作区维护者。`,
      };
    case 'pending':
      return {
        label: '发送中',
        detail: `已开始向${service}发送，尚未收到回执。若长期不变，请让维护者核对。`,
      };
    case 'submitted':
      return {
        label: `${service} 已受理`,
        detail:
          '请求已送达，无需手动确认。ADF 在后续相关任务启动时分批核对，页面状态可能晚于实际写入。',
      };
    case 'completed':
      return {
        label: `已写入 ${service}`,
        detail: '外部服务已保存这条资料。助手是否查阅，取决于后续任务。',
      };
    default:
      return {
        label: '写入结果未知',
        detail: `请让工作区维护者核对${service}的写入回执。ADF 不会自动重发。`,
      };
  }
}

function storage(page: LearningPage, rows: RecordRow[], id: string) {
  if (!rows.length) return;
  const counts = new Map<State, number>();
  for (const { state } of rows) counts.set(state, (counts.get(state) ?? 0) + 1);
  if (counts.size === 1 && counts.has('local')) return el('small', 'muted', '仅保存在本机');
  const details = fold(
    el(
      'span',
      'storage-label',
      counts.has('unknown') && el('span', 'warning', '部分外部写入需核对'),
      page.total > page.pageSize ? '本页保存情况' : '保存情况',
    ),
    id,
    el('p', '', '已存本机。以下为最近一次记录的外部写入状态。'),
  );
  for (const [state, count] of counts) {
    const { label, detail } = storageStatus(state, page.scope.external);
    details.append(el('p', '', el('strong', '', `${label} · ${count} 条`), detail));
  }
  details.classList.add('storage');
  return details;
}

function sharedDetails(
  item: RecordRow,
  labels: Dashboard['runs'][number]['labels'],
  features?: string[],
) {
  if (item.kind !== 'fact') return;
  const proposal = item.context?.proposal;
  const scenario = scenarioLabel(item.context?.metrics, labels);
  const strategy = proposal
    ? { source: 'agent' as const, text: proposal }
    : item.evidence?.strategy;
  const originals = item.materialPorts?.map(port => labels?.[port]?.label ?? materialName(port));
  const shared = [
    '评测结果',
    features?.length && '特征',
    scenario && '场景参数',
    proposal && '方案说明',
    '来源标识',
  ]
    .filter(Boolean)
    .join('、');
  return el(
    'div',
    'shared-details',
    scenario && el('p', 'scenario', scenario),
    strategy && strategyNote({ strategy }),
    features?.length &&
      el('p', 'sharing-note', el('strong', '', '评测器识别的特征'), features.join('、')),
    fold(
      '查看共享内容',
      `fact-${item.id}`,
      el('p', 'sharing-note', el('strong', '', '结果摘要与详情'), shared),
      originals?.length &&
        el('p', 'sharing-note', el('strong', '', '允许按需查阅的原件'), originals.join('、')),
      item.materialPorts === null && el('p', 'warning', '原件无法核对，后续任务只会收到结果记录。'),
      strategy &&
        !proposal &&
        !item.materialPorts?.includes('strategy') &&
        el('p', 'sharing-note', '这条结果记录不附带方案说明。'),
      el('p', 'suggestion-text', item.fact),
    ),
  );
}

const resultHelp = [
  ['如何收集', '工作流核对每轮提交的方案和评测报告后自动保存。未获选或未通过的尝试也可能保留。'],
  ['如何解读', '方案说明由助手提交。评测器给出成绩和特征，成绩反映整份方案的表现。'],
  [
    '谁能查阅',
    '后续任务选中记录后可查阅详情。原件还要满足本次任务的授权和容量限制，实际内容见对应任务的查阅记录。',
  ],
  [
    '外部服务',
    '启用 Hindsight 时可同步结果记录。原件不随记录同步，助手主动查阅后可将内容用于本次模型调用。',
  ],
  [
    '查阅次数',
    '只统计助手打开详情的次数，是否采用需核对提交的方案。未列入目录的结果，后续仍可选入。',
  ],
] as const;

function feedback(
  data: Dashboard,
  page: LearningPage,
  item: RecordRow,
  save: Change,
  developer: boolean,
) {
  const metric = item.measurement;
  const run = data.runs.find(run => run.id === item.origin);
  const label = metric && (run?.labels?.[metric.metric]?.label ?? metric.metric);
  const score = metric?.value === undefined ? '' : ` · ${label} ${number(metric.value)}`;
  const result =
    resultLabel(run, item.evidence) ??
    (metric && `${metric.hardPassed ? '验证通过' : '未通过验证'}${score}`);
  const strategies = item.strategies?.map(
    strategy => run?.labels?.[`adf.strategy.${strategy}`]?.label ?? strategy,
  );
  const name = run ? sourceName(data, run, item.evidence?.round) : '其他来源';
  const correction = item.kind === 'correction';
  const target = item.evidence ? `查看第 ${item.evidence.round} 轮方案` : '查看来源任务';
  const context = el('div', 'inline', originLink(data, item.origin, item.evidence, target));
  const summary = correction
    ? item.fact
    : [name, result ?? feedbackSummary(item.summary, run?.labels), strategies?.join('、')]
        .filter(Boolean)
        .join(' · ');
  if (data.grants.feedback && data.access === 'write')
    context.append(
      writeButton('纠正', () => edit(page, item, 'correct', save, summary), 'plain'),
      writeButton('撤回', () => edit(page, item, 'retract', save, summary), 'plain destructive'),
    );
  const verified = item.evidence?.passed ?? metric?.hardPassed;
  const status = storageStatus(item.state, page.scope.external);
  const appearances = page.recent?.uses[item.id];
  const note = item.context?.proposal ?? item.evidence?.strategy?.text;
  const standalone = !run && !result && !note;
  const header = correction
    ? el(
        'span',
        'correction-title',
        el('span', 'suggestion-text', item.fact),
        el(
          'span',
          'muted',
          [run && name, item.pending && status.label].filter(Boolean).join(' · '),
        ),
      )
    : el(
        'span',
        standalone ? 'feedback-title standalone' : 'feedback-title',
        el(
          'strong',
          '',
          standalone ? feedbackSummary(item.summary) : name,
          item.state === 'unknown' && el('small', 'warning', status.label),
        ),
        !standalone &&
          (result
            ? el('span', verified ? 'outcome-good' : 'outcome-bad', result)
            : el('span', 'muted', feedbackSummary(item.summary, run?.labels))),
        !standalone && el('span', 'feedback-source', note || '本轮未附说明'),
        page.recent &&
          page.recent.runs > 0 &&
          el('span', 'feedback-usage', readCount(appearances, page.recent.incomplete)),
      );
  const details = fold(
    header,
    `feedback-${item.id}`,
    sharedDetails(item, run?.labels, strategies),
    appearances && usage(data, page.scope.id, item.id, appearances),
    item.previous &&
      el('p', 'muted', '被纠正的记录 · ', feedbackSummary(item.previous, run?.labels)),
    item.state === 'unknown' && el('p', 'warning', status.detail),
    developer && el('p', 'source-note', '记录指纹 · ', el('code', '', item.id)),
    context,
  );
  if (page.scope.external && item.state !== 'unknown')
    context.append(el('small', 'muted', status.label));
  details.classList.add('feedback-detail');
  return details;
}

function path(page: LearningPage, offset = 0) {
  return via(
    `learning/${page.scope.id}/${page.history?.run ?? 'all'}/${offset}`,
    returnPath(location.hash),
  );
}

type Tab = 'all' | 'reviews' | 'versions';

function roleName(role: string) {
  return steps[role as keyof typeof steps] ?? role;
}

function chooseScope(view: LearningPage, tab: Tab) {
  const { scope } = view;
  const options = view.options.map(
    source => [source.id, `${source.title} · ${roleName(source.role)}`] as const,
  );
  const choose = select('工作流和角色', options, scope.id);
  choose.title = scope.topics.join(' · ');
  choose.onchange = () => {
    location.hash = `/learning/${choose.value}/${tab}`;
  };
  return choose;
}

function historyRoles(view: LearningPage, history: NonNullable<LearningPage['history']>) {
  if (view.options.length < 2) return;
  const roles = el('nav', 'history-roles');
  roles.setAttribute('aria-label', '切换角色');
  for (const { id, role } of view.options) {
    const count = history.readsByRole?.[role];
    const anchor = link(
      via(`learning/${id}/${history.run}`, returnPath(location.hash)),
      'role-link',
      roleName(role),
      count !== undefined && el('span', 'muted', `查阅 ${count} 次`),
    );
    if (id === view.scope.id) anchor.setAttribute('aria-current', 'page');
    roles.append(anchor);
  }
  return roles;
}

function heading(data: Dashboard, view: LearningPage, tab: Tab, developer: boolean) {
  const { scope, history } = view;
  const previous = returnPath(location.hash)?.split('?back=')[0];
  const source = history && data.runs.find(row => row.id === history.run);
  const fromRun = source && previous?.split('/')[1] === source.id;
  const captions = {
    all: '',
    reviews: '用独立样本验证提示词或技能的改动，再决定是否发布。',
    versions: '查看新任务会使用的版本。运行中的任务会继续使用原版本。',
  };
  return el(
    'header',
    'result-heading',
    el(
      'div',
      'grow',
      el('h1', '', history ? '本次运行的经验使用' : '经验与改进'),
      (history || captions[tab] || developer) &&
        el(
          'p',
          'muted',
          fromRun
            ? sourceName(data, source)
            : history
              ? originLink(data, history.run)
              : captions[tab],
          developer && (history || captions[tab]) && ' · ',
          developer && scope.topics.join(' · '),
        ),
    ),
    !isLibrary(previous) &&
      el(
        'div',
        'view-actions',
        history
          ? link(`learning/${scope.id}`, 'button small', fromRun ? '查看经验库' : '返回经验库')
          : chooseScope(view, tab),
      ),
  );
}

function stages(
  scope: LearningPage['scope'],
  log: NonNullable<LearningPage['releases']>,
  tab: Tab,
) {
  const head = log.versions[0];
  const tabs = el('nav', 'release-tabs');
  tabs.setAttribute('aria-label', '改进步骤');
  const items = [
    ['all', '经验库', scope.external ? 'Hindsight' : '本机'],
    ['reviews', '对照验证', reviewStatus(log)],
    [
      'versions',
      '版本发布',
      !head ? '尚未发布' : head.revoked ? '已暂停跟随' : `稳定版 v${head.revision}`,
    ],
  ] as const;
  for (const [value, name, status] of items) {
    const anchor = link(
      `learning/${scope.id}/${value}`,
      'release-step',
      el('strong', '', name),
      el('span', 'muted', status),
    );
    if (tab === value) anchor.setAttribute('aria-current', 'page');
    if (value !== 'all') tabs.append(icon('arrow', 17));
    tabs.append(anchor);
  }
  return tabs;
}

function feedbackGroup(
  data: Dashboard,
  view: LearningPage,
  kind: RecordRow['kind'],
  save: Change,
  developer: boolean,
) {
  const { total, pageSize, history, offset, recent } = view;
  const rows = view.records.filter(row => row.kind === kind);
  const human = kind === 'correction';
  if (!rows.length && (human || view.records.length)) return;
  const name = human ? '人工纠正' : history ? '本次提交的方案与结果' : '历史方案与实测结果';
  const count = `${total > pageSize ? '本页 ' : ''}${rows.length} 条`;
  const panel = el(
    'section',
    human ? 'experience-section corrections' : 'experience-section feedback-list',
    memoryHeading(
      human ? 'corrections' : 'results',
      name,
      count,
      human
        ? [['生效范围', '后续任务可查阅人工纠正。被纠正的记录退出检索，原任务的成绩不变。']]
        : resultHelp,
      storage(view, rows, human ? 'correction-storage' : 'storage'),
    ),
  );
  if (!rows.length) {
    const message = history
      ? '本次运行还没有留下可供后续任务查阅的结果。'
      : '启用经验的任务完成评测后，结果会自动保存在这里。';
    panel.append(el('p', 'quiet-row', offset ? '这一页已没有记录。' : message));
    return panel;
  }
  if (!human) {
    const reads = recent && recent.runs > 0;
    if (reads) panel.classList.add('with-usage');
    if (rows.some(row => row.origin))
      panel.append(
        el(
          'div',
          'feedback-title column-names',
          el('span', '', '来源任务'),
          el('span', '', '评测结果'),
          el('span', '', '方案说明'),
          reads && el('span', '', `近 ${recent.runs} 次运行查阅`),
        ),
      );
  }
  const additional = human ? 0 : rows.filter(row => !row.origin).length;
  const other =
    additional && additional < rows.length
      ? fold(`其他来源的评测 · ${additional} 条`, 'additional-results')
      : undefined;
  for (const item of rows) {
    const target = !item.origin && other ? other : panel;
    target.append(feedback(data, view, item, save, developer));
  }
  if (other) panel.append(other);
  return panel;
}

function pagination(view: LearningPage) {
  const { offset, pageSize, total } = view;
  return el(
    'div',
    'result-pages',
    offset > 0 && link(path(view, Math.max(0, offset - pageSize)), 'button small', '上一页'),
    el('span', '', `第 ${1 + Math.floor(offset / pageSize)} 页`),
    offset + pageSize < total && link(path(view, offset + pageSize), 'button small', '下一页'),
  );
}

export function learningPage(
  data: Dashboard,
  view: Learning,
  save: Change,
  actions: ReleaseActions,
  developer = false,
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
  const { scope, history, recent, releases, offset } = view;
  const selection = location.hash.split('/')[3];
  const tab = releases && (selection === 'reviews' || selection === 'versions') ? selection : 'all';
  const page = el('div', 'learning', heading(data, view, tab, developer));
  if (view.unavailable)
    page.append(el('p', 'warning', `${view.unavailable} 个工作流的配置暂时无法核实。`));
  if (releases && !history) {
    page.append(stages(scope, releases, tab));
    if (tab !== 'all') {
      page.append(releasePage(data, scope.id, releases, actions, tab === 'versions'));
      return page;
    }
  }
  if (history) {
    const roles = historyRoles(view, history);
    if (roles) page.append(roles);
    page.append(frozenCatalog(data, history));
  } else if (!offset && recent?.insights.length) page.append(insights(data, view, recent));
  else if (!offset && (recent?.incomplete || (scope.external && view.total)))
    page.append(
      el(
        'p',
        'learning-empty muted',
        recent?.incomplete
          ? '部分历史资料无法核对。可以先查看本机保存的评测结果。'
          : '还没有任务收到可核对的模型建议。新建议进入相关任务的目录后，会显示在这里。',
      ),
    );
  for (const kind of ['correction', 'fact'] as const) {
    const group = feedbackGroup(data, view, kind, save, developer);
    if (group) page.append(group);
  }
  if (offset || view.total > view.pageSize) page.append(pagination(view));
  return page;
}
