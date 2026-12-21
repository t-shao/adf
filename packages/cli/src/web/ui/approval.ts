import type { AgentPreview } from '../contracts.js';
import { el, fold, icon } from './elements.js';

const inputNames: Record<string, string> = {
  baseline: '基线文件',
  source: '原始输入',
  reproduction: '复现记录',
  diagnosis: '诊断',
  previous: '上轮修复',
  incumbent: '当前最佳方案',
  adfGuidance: '本次建议',
  adfMemory: '经验目录',
};

const kinds = { fact: '历史事实', correction: '用户纠正', suggestion: '模型建议' };
export const uncertainty = { low: '低', medium: '中', high: '高', unknown: '未知' };
interface Advice {
  text: string;
  uncertainty: keyof typeof uncertainty;
}
interface CatalogEntry {
  kind: keyof typeof kinds;
  summary: string;
  text: string;
  sources: { summary: string }[];
  suggestion?: Advice;
  uncertainty?: Advice['uncertainty'];
}
interface Catalog {
  entries: CatalogEntry[];
  limits: { recallCalls: number; recallBytes: number };
}

/** Only the bound memory port adds a final catalog. Static references are always shown verbatim. */
export function readCatalog(agent: AgentPreview) {
  const raw = agent.memories.at(-1);
  if (!raw || !agent.inputs.includes('adfMemory')) return;
  try {
    const { entries, limits }: Catalog = JSON.parse(raw);
    if (!Number.isSafeInteger(limits.recallCalls) || !Number.isSafeInteger(limits.recallBytes))
      return;
    if (
      !Array.isArray(entries) ||
      entries.some(
        entry =>
          !Object.hasOwn(kinds, entry.kind) ||
          typeof entry.summary !== 'string' ||
          typeof entry.text !== 'string' ||
          !Array.isArray(entry.sources) ||
          !entry.sources.length ||
          entry.sources.some(source => typeof source.summary !== 'string') ||
          (entry.suggestion && typeof entry.suggestion.text !== 'string'),
      )
    )
      return;
    return { entries, limits, raw };
  } catch {
    // Other versions remain readable as the original, exact approval text.
    return;
  }
}

function advice(text: string, level?: Advice['uncertainty']) {
  const label = level && Object.hasOwn(uncertainty, level) ? uncertainty[level] : '未知';
  return el('div', '', el('strong', 'warning', `模型建议 · 不确定性${label}`), el('p', '', text));
}

export function sourceLabel(summary: string, source: string) {
  if (summary === `Same input. ${source}`) return '相同输入';
  if (summary === `Different input. ${source}`) return '其他输入';
  return '来源';
}

function catalogDetails({ entries, limits, raw }: Catalog & { raw: string }) {
  const count = entries.length;
  const list = fold(
    `可查经验（${count} 条）`,
    'catalog',
    el(
      'p',
      'muted',
      count
        ? `助手先收到摘要，按需查询详情。每次会话最多查询 ${limits.recallCalls} 次，总计 ${limits.recallBytes} 字节。`
        : '本次没有可供查询的经验。',
    ),
  );
  for (const entry of entries) {
    const item = el('article', 'reference');
    if (entry.kind === 'suggestion') item.append(advice(entry.text, entry.uncertainty));
    else item.append(el('strong', '', kinds[entry.kind]), el('p', '', entry.text));
    if (entry.suggestion) item.append(advice(entry.suggestion.text, entry.suggestion.uncertainty));
    for (const source of entry.sources) {
      const label = sourceLabel(entry.summary, source.summary);
      item.append(el('p', 'muted', label, ' · ', source.summary));
    }
    list.append(item);
  }
  list.append(fold('查看目录与来源原文', 'catalog-source', el('pre', '', raw)));
  return list;
}

export function agentPreview(agent: AgentPreview) {
  const inputs = agent.inputs.map(port => inputNames[port] ?? port);
  const permission =
    agent.permissions === 'workspace-write'
      ? '可修改工作区文件'
      : agent.permissions === 'read-only'
        ? '只读访问工作区'
        : agent.permissions;
  const runner = agent.runner.id === 'codex' ? 'Codex' : agent.runner.id;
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
    agent.guidance?.length &&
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
  if (catalog) section.append(catalogDetails(catalog));
  return section;
}
