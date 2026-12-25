import { inputName } from '../../templates/presentation.js';
import type { AgentPreview, RunSummary } from '../contracts.js';
import { el, fold, icon } from './elements.js';
import {
  type Context,
  feedbackSummary,
  guidance,
  materialName,
  readingText,
  scenarioLabel,
  sourceLabel,
  uncertaintyLabel,
} from './memory-text.js';

const kinds = { fact: '评测事实', correction: '人工纠正', suggestion: '模型归纳' };
interface Advice {
  text: string;
  uncertainty: NonNullable<Parameters<typeof uncertaintyLabel>[0]>;
}
interface CatalogEntry {
  kind: keyof typeof kinds;
  summary: string;
  context?: Context;
  text: string;
  sources: { summary: string }[];
  suggestion?: Advice;
  uncertainty?: Advice['uncertainty'];
}
interface Catalog {
  materials?: Record<string, { port: string; text: string; counterexample?: string }>;
  entries: CatalogEntry[];
  limits: { recallCalls: number; recallBytes: number };
}

function validContext(context: Context | undefined) {
  if (context === undefined) return true;
  if (!context || typeof context !== 'object' || Array.isArray(context)) return false;
  const { proposal, metrics } = context;
  return (
    Object.keys(context).every(key => key === 'proposal' || key === 'metrics') &&
    (proposal === undefined || typeof proposal === 'string') &&
    (metrics === undefined ||
      (metrics !== null &&
        typeof metrics === 'object' &&
        !Array.isArray(metrics) &&
        Object.values(metrics).every(Number.isFinite)))
  );
}

/** Only the bound memory port adds a final catalog. Static references are always shown verbatim. */
export function readCatalog(agent: AgentPreview) {
  const raw = agent.memories.at(-1);
  if (!raw || !agent.inputs.includes('adfMemory')) return;
  try {
    const { entries, limits, materials }: Catalog = JSON.parse(raw);
    if (!Number.isSafeInteger(limits.recallCalls) || !Number.isSafeInteger(limits.recallBytes))
      return;
    if (
      !Array.isArray(entries) ||
      entries.some(
        entry =>
          !Object.hasOwn(kinds, entry.kind) ||
          typeof entry.summary !== 'string' ||
          typeof entry.text !== 'string' ||
          !validContext(entry.context) ||
          !Array.isArray(entry.sources) ||
          !entry.sources.length ||
          entry.sources.some(source => typeof source.summary !== 'string') ||
          (entry.suggestion && typeof entry.suggestion.text !== 'string'),
      )
    )
      return;
    if (
      materials !== undefined &&
      (!materials ||
        typeof materials !== 'object' ||
        Array.isArray(materials) ||
        Object.entries(materials).some(([id, item]) => {
          const match = /^M([1-9]\d*)\.R[1-8]$/.exec(id);
          return (
            !match ||
            !entries[Number(match[1]) - 1] ||
            typeof item.port !== 'string' ||
            (item.counterexample !== undefined && typeof item.counterexample !== 'string') ||
            typeof item.text !== 'string'
          );
        }))
    )
      return;
    return { entries, limits, raw, ...(materials && { materials }) };
  } catch {
    // Other versions remain readable as the original, exact approval text.
    return;
  }
}

function catalogDetails(
  { entries, limits, raw, materials }: Catalog & { raw: string },
  run: RunSummary,
) {
  const list = fold(
    `助手可查的资料（${entries.length} 条）`,
    'catalog',
    el(
      'p',
      'muted',
      entries.length
        ? `助手先看到摘要，每次会话最多查阅 ${limits.recallCalls} 次。展开每条可核对完整内容。`
        : '本次没有可供查阅的资料。',
    ),
  );
  for (const [index, entry] of entries.entries()) {
    const source = entry.sources[0]!.summary;
    const relation = sourceLabel(entry.summary, source, entry.context?.metrics);
    const advice = entry.kind === 'suggestion' ? entry : entry.suggestion;
    const summary = advice
      ? readingText(advice.text, run.labels)
      : entry.kind === 'correction'
        ? entry.text
        : feedbackSummary(source, run);
    const scenario = scenarioLabel(entry.context?.metrics, run.labels);
    const parts = advice && guidance(summary);
    const heading = el(
      'span',
      'approval-summary',
      el(
        'span',
        'muted',
        parts ? '策略建议' : advice ? kinds.suggestion : kinds[entry.kind],
        relation !== '来源' && ` · ${relation}`,
        advice && ` · ${uncertaintyLabel(advice.uncertainty)}`,
      ),
      el('span', '', parts?.scenario ?? summary),
    );
    const item = fold(
      heading,
      `reference-${index}`,
      scenario && el('p', 'source-note', scenario),
      entry.context?.proposal &&
        el('p', 'strategy', el('span', 'muted', '助手提交的方案说明'), entry.context.proposal),
      el('p', 'suggestion-text', entry.text),
    );
    item.classList.add('reference');
    if (entry.suggestion) item.append(el('p', 'suggestion-text', entry.suggestion.text));
    for (const point of entry.sources)
      item.append(
        el(
          'p',
          'muted',
          sourceLabel(entry.summary, point.summary, entry.context?.metrics),
          ' · ',
          point.summary,
        ),
      );
    for (const [id, material] of Object.entries(materials ?? {})) {
      if (!id.startsWith(`M${index + 1}.R`)) continue;
      if (material.counterexample)
        item.append(
          el('p', 'strategy', el('span', 'muted', '启动时可见的反例'), material.counterexample),
        );
      item.append(
        fold(
          `可查阅原件 · ${materialName(material.port, run.workflow)}`,
          `approval-${id}`,
          el('pre', '', material.text),
        ),
      );
    }
    list.append(item);
  }
  list.append(
    fold(
      '查看目录与来源原文',
      'catalog-source',
      el('p', 'muted', `本次会话最多读取 ${limits.recallBytes} 字节。`),
      el('pre', '', raw),
    ),
  );
  return list;
}

export function agentPreview(agent: AgentPreview, run: RunSummary) {
  const inputs = agent.inputs.map(port => inputName(port, run.workflow));
  const permission =
    agent.permissions === 'workspace-write'
      ? '可修改工作区文件'
      : agent.permissions === 'read-only'
        ? '只读访问工作区'
        : agent.permissions;
  const runner = agent.runner.id === 'codex' ? 'Codex' : agent.runner.id.toUpperCase();
  const model = agent.model === `${agent.runner.id} default` ? '默认模型' : agent.model;
  const section = el(
    'div',
    'agent',
    el(
      'div',
      'agent-permissions',
      icon('code', 17),
      el('strong', '', runner),
      model,
      el('span', '', permission),
    ),
    el('p', 'muted', `将使用${inputs.join('、') || '预设任务资料'}。授权仅对本次调用有效。`),
    agent.browserLogin &&
      el(
        'p',
        'muted',
        '本次将在浏览器中登录 Google。AGY 仅在这次尝试中使用临时授权目录，进程停止后清理。',
      ),
    agent.loginProfile &&
      el(
        'p',
        'muted',
        `本次复用 ADF 专用的 AGY 登录（${agent.loginProfile}）。使用新的隔离目录，仅允许文件工具。登录失效时停止。`,
      ),
    agent.trajectory === 'development' &&
      el(
        'p',
        'muted',
        '本次将在本机保留开发轨迹原件。指令、工具参数、返回、错误和 CLI 记录的推理内容可能含敏感信息。超过 16 MiB 时不保留原文。',
      ),
    agent.archiveSession &&
      el('p', 'muted', '本次将保留助手公开的消息和工具执行状态，供本机复盘。'),
    agent.guidance &&
      agent.guidance.length > 0 &&
      fold(
        '本次调用将收到的建议',
        'suggestions-approval',
        ...agent.guidance.map(message => el('p', 'suggestion-text', message)),
      ),
    fold(
      '查看完整指令',
      'prompt',
      el(
        'p',
        'muted',
        `${agent.runner.id}@${agent.runner.version} · ${agent.model} · ${agent.permissions}`,
      ),
      el('pre', '', agent.prompt),
    ),
  );
  if (agent.skills?.length)
    section.append(
      fold(
        `技能说明（${agent.skills.length}）`,
        'skills',
        ...agent.skills.map(text => el('pre', '', text)),
      ),
    );
  const catalog = readCatalog(agent);
  const references = catalog ? agent.memories.slice(0, -1) : agent.memories;
  if (references.length)
    section.append(
      fold(
        `参考资料（${references.length}）`,
        'memories',
        ...references.map(text => el('pre', '', text)),
      ),
    );
  if (catalog) section.append(catalogDetails(catalog, run));
  return section;
}
