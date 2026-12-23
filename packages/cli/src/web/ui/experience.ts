import type { Appearance, Insight, LearningPage } from '../../improvement/memory.js';
import type { Dashboard, RunSummary } from '../contracts.js';
import { button, el, fold, icon, link } from './elements.js';
import { help } from './help.js';
import { measure, metricName, title } from './language.js';
import { runNumbers } from './lineage.js';
import {
  feedbackSummary,
  guidance,
  materialName,
  readingText,
  scenarioLabel,
  sourceLabel,
  uncertaintyLabel,
} from './memory-text.js';
import { displayName } from './results.js';
import { fromHere } from './routes.js';

type History = NonNullable<LearningPage['history']>;
type Reference = Insight['sources'][number];
type Recent = NonNullable<LearningPage['recent']>;

export function memoryHeading(
  id: string,
  title: string,
  count: string,
  tips: readonly (readonly [string, string])[],
  action?: HTMLElement,
) {
  const toggle = help(`关于${title}`, id, tips);
  return el(
    'div',
    'section-heading',
    el('div', 'memory-title', el('h2', '', title, el('span', 'muted', ` · ${count}`)), toggle),
    action,
  );
}

const numbers = new WeakMap<Dashboard, ReturnType<typeof runNumbers>>();

export function sourceName(data: Dashboard, run: RunSummary, round?: number) {
  if (!numbers.has(data)) numbers.set(data, runNumbers(data.runs));
  const number = numbers.get(data)?.get(run.id);
  const name = displayName(data, run, false) ?? title(run);
  return [
    number && `#${number}`,
    name,
    run.origin && '探索分支',
    run.rerunOf && '重跑',
    round && `第 ${round} 轮`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function originLink(
  data: Dashboard,
  id?: string,
  evidence?: Reference['evidence'],
  label?: string,
) {
  const run = id ? data.runs.find(row => row.id === id) : undefined;
  if (!run) return;
  const path = evidence ? `results/${run.id}/round/${evidence.round}` : `results/${run.id}`;
  return link(
    fromHere(path),
    'text-link source-run',
    label ?? sourceName(data, run, evidence?.round),
    icon('arrow', 15),
  );
}

export function resultLabel(run: RunSummary | undefined, evidence: Reference['evidence']) {
  if (!run || !evidence) return;
  const verdict = evidence.delivered ? '最终交付' : evidence.passed ? '验证通过' : '未通过验证';
  if (evidence.score === undefined) return verdict;
  return `${verdict} · ${metricName(run)} ${measure(run, evidence.score)}`;
}

// A provider may list sources in reverse order. Preserve its order across different runs.
export function inRoundOrder(sources: Reference[]) {
  const run = sources[0]?.origin;
  if (!run || !sources.every(source => source.origin === run && source.evidence)) return sources;
  return [...sources].sort((left, right) => left.evidence!.round - right.evidence!.round);
}

function openRecord(id: string) {
  const record = document.getElementById(`feedback-${id}`);
  if (!(record instanceof HTMLDetailsElement)) return;
  const group = record.parentElement?.closest('details');
  if (group) group.open = true;
  record.open = true;
  const content = record.querySelector<HTMLDetailsElement>('.shared-details details');
  if (content) content.open = true;
  record.querySelector('summary')?.focus({ preventScroll: true });
  record.scrollIntoView({ block: 'nearest' });
}

function references(data: Dashboard, sources: Reference[]) {
  const list = el('ul', 'insight-sources');
  const shared =
    sources.length > 1 &&
    sources.every(source => source.origin === sources[0]?.origin && source.evidence);
  const common = shared && data.runs.find(run => run.id === sources[0]?.origin);
  for (const source of inRoundOrder(sources)) {
    const run = data.runs.find(row => row.id === source.origin);
    const result = resultLabel(run, source.evidence);
    if (!run) {
      const summary = feedbackSummary(source.summary);
      const id = source.recordId;
      list.append(
        el(
          'li',
          '',
          id
            ? button(summary, () => openRecord(id), 'text-link source-run')
            : el('span', 'source-result', summary),
        ),
      );
      continue;
    }
    const destination = originLink(
      data,
      source.origin,
      source.evidence,
      common && source.evidence ? `第 ${source.evidence.round} 轮` : undefined,
    );
    if (common && destination)
      destination.setAttribute('aria-label', sourceName(data, common, source.evidence?.round));
    list.append(
      el(
        'li',
        '',
        destination,
        el('span', 'source-result', result ?? feedbackSummary(source.summary, run?.labels)),
      ),
    );
  }
  if (!common) return list;
  return el('div', 'common-run', el('p', '', sourceName(data, common)), list);
}

function readLabel(reads: number, partial: boolean) {
  if (reads) return `${partial ? '至少' : ''}查阅 ${reads} 次`;
  return partial ? '查阅情况不完整' : '未查阅详情';
}

export function readCount(appearances?: Appearance[], incomplete = false) {
  if (!appearances?.length) return incomplete ? '记录不全' : '未列入目录';
  const total = appearances.reduce((sum, row) => sum + row.reads, 0);
  const partial = incomplete || appearances.some(row => row.partial);
  if (!total) return partial ? '记录不全' : '可查，未打开';
  return `${partial ? '至少 ' : ''}${total} 次`;
}

export function usage(data: Dashboard, scope: string, key: string, appearances: Appearance[]) {
  const seen = appearances.some(row => row.reads > 0);
  const count = seen
    ? `助手查阅 ${readCount(appearances)}`
    : `进入 ${appearances.length} 次目录 · ${appearances.some(row => row.partial) ? '查阅记录不全' : '未打开详情'}`;
  const detail = fold(count, `appearances-${key}`);
  for (const row of appearances) {
    const run = data.runs.find(item => item.id === row.run);
    if (!run) continue;
    detail.append(
      el(
        'div',
        'appearance',
        link(
          fromHere(`learning/${scope}/${row.run}/0/${row.entry}`),
          'text-link source-run',
          sourceName(data, run),
          icon('arrow', 15),
        ),
        el('span', 'muted', readLabel(row.reads, row.partial)),
      ),
    );
  }
  detail.classList.add('usage');
  return detail;
}

function lesson(parts: NonNullable<ReturnType<typeof guidance>>, omitScenario = false) {
  return el(
    'div',
    'strategy-guide',
    !omitScenario && el('h3', '', parts.scenario),
    el(
      'dl',
      '',
      el('dt', 'try', '优先尝试'),
      el('dd', '', parts.approach),
      el('dt', 'caution', '需要谨慎'),
      el('dd', '', parts.caution),
    ),
  );
}

function insight(data: Dashboard, scope: string, item: Insight) {
  const { appearances, sources, text, uncertainty, key } = item;
  const first = data.runs.find(run => run.id === sources[0]?.origin);
  const reading = readingText(text, first?.labels);
  const parts = guidance(reading);
  const tools = el(
    'div',
    'insight-tools',
    parts && fold('如何验证', `test-${key}`, el('p', '', parts.test)),
    usage(data, scope, key, appearances),
    uncertainty !== 'unknown' && el('span', 'muted', uncertaintyLabel(uncertainty)),
    (reading !== text || !!parts) &&
      fold('模型原文', `insight-${key}`, el('p', 'suggestion-text', text)),
  );
  for (const disclosure of tools.querySelectorAll('details')) disclosure.name = key;
  return el(
    'article',
    'insight-row',
    el('div', 'insight-body', parts ? lesson(parts) : el('p', 'suggestion-text', reading), tools),
    el(
      'div',
      'source-list',
      el(
        'h3',
        '',
        item.crossInput
          ? `不同输入 · ${sources.length} 条来源`
          : sources.length > 1
            ? `对照来源 · ${sources.length} 条`
            : '仅有一条来源',
      ),
      references(data, sources),
    ),
  );
}

// Prefer comparisons that incorporate more of the same evidence. A different set of
// sources stays visible. The other readings remain available in their original form.
export function broaderComparisons(lessons: Insight[]) {
  const conditional = lessons.filter(item => item.crossInput);
  const reports = conditional.map(item => new Set(item.sources.map(source => source.reportDigest)));
  return conditional.filter(
    (item, index) =>
      !reports.some(
        other =>
          other.size > reports[index]!.size &&
          item.sources.every(source => other.has(source.reportDigest)),
      ),
  );
}

export function insights(data: Dashboard, page: LearningPage, recent: Recent) {
  const { insights, runs, incomplete } = recent;
  const lessons = insights.filter(item => guidance(item.text));
  const comparisons = lessons.filter(item => item.sources.length > 1);
  const conditional = broaderComparisons(comparisons);
  const primary = [conditional, comparisons, lessons].find(group => group.length) ?? insights;
  const section = el(
    'section',
    'experience-section model-notes',
    memoryHeading(
      'insights',
      lessons.length ? '下一次可以怎么试' : '模型归纳',
      `${primary.length} 条`,
      [
        [
          '建议来源',
          `模型根据历史方案和实测结果归纳。这里只列出最近 ${runs} 次运行中能核对来源的建议。`,
        ],
        ['适用范围', '建议的可信度默认未评估。换了输入，需要重新验证。'],
        ['如何核对', '从来源查看原方案。点「助手查阅」查看哪些任务读过建议。'],
      ],
    ),
    incomplete && el('p', 'warning', '部分历史资料无法核对，仅显示能追溯到当前记录的归纳。'),
  );
  const more = fold(`再看 ${primary.length - 2} 条`, 'more-insights');
  for (const [index, item] of primary.entries()) {
    const target = index < 2 ? section : more;
    target.append(insight(data, page.scope.id, item));
  }
  if (primary.length > 2) section.append(more);
  const secondary = insights.filter(item => !primary.includes(item));
  if (secondary.length) {
    const title = secondary.every(item => item.sources.length === 1 && guidance(item.text))
      ? '仅有单一来源的建议'
      : '其他历史建议';
    const other = fold(`${title} · ${secondary.length} 条`, 'other-insights');
    for (const item of secondary) other.append(insight(data, page.scope.id, item));
    section.append(other);
  }
  return section;
}

function catalogEntry(data: Dashboard, history: History, item: History['entries'][number]) {
  const first = item.sources[0];
  const relation = first && sourceLabel(item.summary, first.summary, item.context?.metrics);
  const run = first && data.runs.find(row => row.id === first.origin);
  const scenario = scenarioLabel(item.context?.metrics, run?.labels);
  const advice = item.kind === 'suggestion' ? item : item.suggestion;
  const reading = advice && readingText(advice.text, run?.labels);
  const parts = reading ? guidance(reading) : undefined;
  const detailReads =
    item.reads - item.materials.reduce((total, material) => total + material.reads, 0);
  const label = item.kind === 'correction' ? '人工纠正' : '历史结果';
  const separate = item.kind === 'suggestion';
  const summary = separate
    ? (parts?.scenario ?? reading)
    : item.kind === 'correction'
      ? item.text
      : feedbackSummary(first?.summary ?? item.summary, run?.labels);
  const header = el(
    'span',
    'round-heading',
    el(
      'span',
      'muted',
      item.crossInput ? '跨输入建议' : separate ? (parts ? '策略建议' : '模型归纳') : label,
    ),
    el('strong', 'grow', summary),
    el('span', item.reads ? 'round-win' : 'muted', readLabel(item.reads, history.partial)),
  );
  const details = fold(
    header,
    `entry-${item.id}`,
    item.readRounds.length &&
      el(
        'div',
        'inline',
        ...item.readRounds.map(round =>
          link(
            fromHere(`results/${history.run}/round/${round}`),
            'text-link',
            `第 ${round} 轮查阅`,
            icon('arrow', 15),
          ),
        ),
      ),
    relation && relation !== '来源' && el('p', 'source-note', relation),
    scenario && el('p', 'source-note', scenario),
    ...item.materials.flatMap(material =>
      material.counterexample
        ? [el('p', 'strategy', el('span', 'muted', '启动时可见的反例'), material.counterexample)]
        : [],
    ),
    item.context?.proposal &&
      el('p', 'strategy', el('span', 'muted', '助手提交的方案说明'), item.context.proposal),
    item.suggestion && el('h3', 'memory-source-heading', '随结果附带的建议'),
    parts && lesson(parts, separate),
    parts && fold('如何验证', `test-${item.id}`, el('p', '', parts.test)),
    item.suggestion && !parts && reading && el('p', 'suggestion-text', reading),
    advice &&
      advice.uncertainty !== 'unknown' &&
      el('p', 'muted', uncertaintyLabel(advice.uncertainty)),
    item.materials.length && el('h3', 'memory-source-heading', '可查阅的原件'),
    ...item.materials.map(material =>
      fold(
        el(
          'span',
          'material-heading',
          el('strong', '', run?.labels?.[material.port]?.label ?? materialName(material.port)),
          el(
            'span',
            material.reads ? 'round-win' : 'muted',
            readLabel(material.reads, history.partial),
          ),
        ),
        `source-${material.id}`,
        el('pre', 'suggestion-text', material.text),
      ),
    ),
    el('h3', 'memory-source-heading', '核对来源任务'),
    references(data, item.sources),
    fold(
      '核对启动摘要和查阅正文',
      `catalog-fact-${item.id}`,
      el('p', 'source-note', '进入目录时的摘要'),
      el('p', 'suggestion-text', item.excerpt),
      el('p', 'source-note', detailReads ? '查阅返回的正文' : '可按需查阅的正文'),
      el('p', 'suggestion-text', item.text),
      item.context?.metrics && el('p', 'suggestion-text', JSON.stringify(item.context.metrics)),
      item.context?.proposal && el('p', 'suggestion-text', item.context.proposal),
      item.suggestion && el('p', 'suggestion-text', item.suggestion.text),
    ),
  );
  details.classList.add('catalog-entry');
  return details;
}

export function frozenCatalog(data: Dashboard, history: History) {
  const entries = history.entries;
  const read = entries
    .filter(row => row.reads)
    .sort((left, right) => left.firstRead - right.firstRead);
  const panel = el(
    'section',
    'experience-section',
    memoryHeading('catalog', '助手查阅了什么', `已打开 ${read.length} / ${entries.length} 条`, [
      ['启动摘要', '运行启动时固定目录，之后撤回的资料也可能留在本次记录里。'],
      ['查阅顺序', '按首次打开详情的顺序排列。查阅次数不说明助手是否采用。'],
      ['详情范围', '启动时只展示摘要与目录。正文、模型建议和获准的原件分别按需查阅。'],
      ['模型建议', '可信度默认未评估，换了输入仍需验证。'],
    ]),
    history.partial && el('p', 'warning', '查阅记录不完整，以下仅统计可核对的部分。'),
  );
  if (!entries.length) {
    panel.append(el('p', 'quiet-row', '这次运行启动时没有选入历史资料。'));
    return panel;
  }
  for (const item of read) panel.append(catalogEntry(data, history, item));
  const rest = entries.filter(item => !item.reads);
  if (rest.length) {
    const other = fold(
      history.partial ? `未见查阅记录 · ${rest.length} 条` : `可查但未打开详情 · ${rest.length} 条`,
      'not-read',
    );
    other.open = !read.length;
    for (const item of rest) other.append(catalogEntry(data, history, item));
    panel.append(other);
  }
  return panel;
}
