import { legacyFeedback } from '../../templates/presentation.js';
import type { LearningPage, RunSummary } from '../contracts.js';

export { materialName } from '../../templates/presentation.js';

import { number } from './language.js';

const uncertainty = { low: '低', medium: '中', high: '高', unknown: '未知' };

export function uncertaintyLabel(level?: keyof typeof uncertainty) {
  return level && level !== 'unknown' && Object.hasOwn(uncertainty, level)
    ? `不确定性${uncertainty[level]}`
    : '可信度未评估';
}

export function sourceLabel(summary: string, source: string, metrics?: Context['metrics']) {
  if (metrics) {
    const details = Object.entries(metrics)
      .map(([key, value]) => `${key}=${value}`)
      .join(', ');
    source = `${details}. ${source}`;
  }
  if (summary === `Same input. ${source}`) return '相同输入';
  if (summary === `Different input. ${source}`) return '其他输入';
  return '来源';
}

type Labels = RunSummary['labels'];

function strategyName(key: string, labels: Labels) {
  return labels?.[`adf.strategy.${key}`]?.label ?? key;
}

export function feedbackSummary(summary: string, run?: Pick<RunSummary, 'workflow' | 'labels'>) {
  const fact = legacyFeedback(run?.workflow, summary);
  if (!fact) return summary;
  const { label, key, value, tags } = fact;
  const labels = run?.labels;
  const metric = key ? labels?.[key] : undefined;
  const parts = [label];
  if (key && value) {
    if (!Number.isFinite(Number(value))) return summary;
    parts.push(`${metric?.label ?? key} ${number(Number(value))}${metric?.unit ?? ''}`);
  }
  if (tags)
    parts.push(
      tags
        .split(', ')
        .map(name => strategyName(name, labels))
        .join('、'),
    );
  return parts.join(' · ');
}

// Only the reading view uses short decimals and workflow-provided feature names.
// The original text remains available alongside, including exact numbers.
export function readingText(text: string, labels?: Labels) {
  const compact = text.replace(
    /(^|[^.\w-])(\d{1,9}\.\d{5,})(?=(?:[x×](?![a-zA-Z0-9])|\s*倍))/gu,
    (_, before: string, raw: string) => `${before}≈${number(Number(raw))}`,
  );
  if (!labels) return compact;
  return compact.replace(
    /（([a-z][a-z0-9-]+)）|[a-zA-Z0-9_-]+/g,
    (term, alias: string | undefined) => {
      if (alias) return term;
      return strategyName(term, labels);
    },
  );
}

// The example requests these headings. Other providers and older notes stay verbatim.
export function guidance(text: string) {
  const sections = text.trim().split(/【(适用场景|优先尝试|需要谨慎|如何验证)】/u);
  if (
    sections.length !== 9 ||
    sections[0] ||
    sections[1] !== '适用场景' ||
    sections[3] !== '优先尝试' ||
    sections[5] !== '需要谨慎' ||
    sections[7] !== '如何验证'
  )
    return;
  const content = [sections[2]!, sections[4]!, sections[6]!, sections[8]!].map(value =>
    value.trim().replace(/^[:：]\s*/u, ''),
  );
  if (!content.every(Boolean)) return;
  return {
    scenario: content[0]!,
    approach: content[1]!,
    caution: content[2]!,
    test: content[3]!,
  };
}

export type Context = NonNullable<LearningPage['records'][number]['context']>;

export function scenarioLabel(metrics?: Context['metrics'], labels?: Labels) {
  if (!metrics) return;
  return Object.entries(metrics)
    .map(([name, value]) => {
      const field = labels?.[name];
      return `${field?.label ?? name} ${number(value)}${field?.unit ?? ''}`;
    })
    .join(' · ');
}
