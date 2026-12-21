import type { History, RunDetail, StepEvidence } from '../contracts.js';
import { trend } from './chart.js';
import { button, el, fact, icon, iconButton } from './elements.js';
import { description, inProgress, measure, metricName, number, steps, time } from './language.js';

const results = {
  completed: '已完成',
  approved: '已确认',
  passed: '验证通过',
  failed: '未通过',
  aborted: '已中止',
  declined: '已拒绝',
  invalid: '无有效成绩',
};
const explanations = {
  reproduce: '按照预设重现问题，记录可复查的输入。',
  diagnose: '分析复现结果，生成诊断建议。',
  review: '由使用者确认诊断，再决定是否继续修复。',
  fix: '根据诊断和已有修复记录生成候选文件。',
  verify: '使用预设的验证规则检查本轮文件。',
  prepare: '固定本次运行的输入，作为后续各轮的起点。',
  generate: '根据原始输入和已有最佳方案生成候选文件。',
  evaluate: '先核对候选结果是否正确，只有通过验证的成绩才能参与选择。',
  select: '按目标方向选取最佳有效方案。成绩相同时保留较早的方案。',
  consume: '核对交付文件与最佳方案的内容一致。',
};

export function groups(history: History) {
  const result: { round?: number; indexes: number[] }[] = [];
  for (const [index, event] of history.events.entries()) {
    const last = result.at(-1);
    if (event.round && last?.round === event.round) last.indexes.push(index);
    else result.push({ ...(event.round ? { round: event.round } : {}), indexes: [index] });
  }
  return result;
}

function outcome(run: RunDetail, event: StepEvidence) {
  if (event.score !== undefined) return measure(run, event.score);
  if (event.best !== undefined) return `最佳 ${measure(run, event.best)}`;
  return results[event.result];
}

function dot(event: StepEvidence) {
  const trouble = ['failed', 'aborted', 'declined', 'invalid'].includes(event.result);
  return el(
    'span',
    trouble ? 'node warning' : 'node complete',
    icon(trouble ? 'close' : 'check', 12),
  );
}

export function explanation(run: RunDetail, event: StepEvidence) {
  if (event.stage !== 'evaluate' || event.score === undefined || !event.round)
    return explanations[event.stage];
  const previous = run.history?.events.find(
    item =>
      item.stage === 'evaluate' && item.round === event.round! - 1 && item.result === 'passed',
  );
  if (previous?.score === undefined) return explanations.evaluate;
  const delta = event.score - previous.score;
  if (!Number.isFinite(delta)) return explanations.evaluate;
  const name = metricName(run);
  if (!delta) return `${name}与上一轮相同。`;
  return `${name}比上一轮${delta < 0 ? '减少' : '增加'} ${measure(run, Math.abs(delta))}。`;
}

/** Includes queueing and review time. This is not a benchmark measurement. */
export function interval(ms: number) {
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60000) return `${number(ms / 1000)} 秒`;
  return `${Math.floor(ms / 60000)} 分 ${Math.floor((ms % 60000) / 1000)} 秒`;
}

function evidence(run: RunDetail, event?: StepEvidence) {
  if (!event) return el('p', 'muted', '暂无已完成的步骤。');
  const caption = event.round ? `第 ${event.round} 轮 · ${steps[event.stage]}` : steps[event.stage];
  const panel = el(
    'section',
    'evidence',
    el(
      'div',
      'section-heading',
      el('h2', '', caption),
      el('small', 'muted', time(event.at, 'clock')),
    ),
    el('p', 'muted', explanation(run, event)),
    fact('结果', results[event.result]),
  );
  if (event.reviewed && event.stage !== 'review')
    panel.append(fact('执行审批', event.result === 'declined' ? '已拒绝' : '已确认'));
  if (event.score !== undefined || event.best !== undefined)
    panel.append(
      fact(
        event.score !== undefined ? metricName(run) : '截至本轮最佳',
        measure(run, event.score ?? event.best),
      ),
    );
  if (event.intervalMs !== undefined)
    panel.append(
      fact(
        event.reviewed || event.stage === 'review' ? '记录间隔（含等待）' : '记录间隔',
        interval(event.intervalMs),
      ),
    );
  if (event.stage === 'evaluate' && event.result === 'failed')
    panel.append(el('p', 'warning', '本轮未通过验证，已从成绩比较中排除。'));
  if (event.stage === 'verify' && event.result === 'failed')
    panel.append(el('p', 'warning', '修复未通过检查，仍需修改。'));
  return panel;
}

const selectedEvents = new Map<string, StepEvidence>();

export function initialStep(events: StepEvidence[], saved?: StepEvidence) {
  if (saved) {
    const index = events.findIndex(
      event => event.stage === saved.stage && event.round === saved.round && event.at === saved.at,
    );
    if (index >= 0) return index;
  }
  const last = events.at(-1);
  if (
    last &&
    (last.result === 'declined' ||
      last.result === 'aborted' ||
      last.stage === 'fix' ||
      last.stage === 'generate')
  )
    return events.length - 1;
  const assessment = events.findLastIndex(
    event => event.stage === 'evaluate' || event.stage === 'verify',
  );
  return assessment === -1 ? events.length - 1 : assessment;
}

type Group = ReturnType<typeof groups>[number];
function assessment(events: StepEvidence[], group: Group) {
  return group.indexes.find(index => events[index]!.stage === 'evaluate') ?? group.indexes.at(-1)!;
}

function roundPicker(run: RunDetail, rounds: Group[], choose: (index: number) => void) {
  const events = run.history!.events;
  const picker = el('select');
  picker.id = 'round-picker';
  picker.setAttribute('aria-label', '定位轮次');
  for (const group of rounds) {
    const event = events[assessment(events, group)]!;
    picker.add(new Option(`第 ${group.round} 轮 · ${outcome(run, event)}`, String(group.round)));
  }
  const jump = (index: number) => {
    const group = rounds[index];
    if (group) choose(assessment(events, group));
  };
  picker.onchange = () => jump(picker.selectedIndex);
  const prev = iconButton('上一轮', 'back', () => jump(picker.selectedIndex - 1));
  const next = iconButton('下一轮', 'arrow', () => jump(picker.selectedIndex + 1));
  return {
    node: el('div', 'round-picker', prev, picker, next),
    select(round: number) {
      picker.value = String(round);
      prev.disabled = picker.selectedIndex === 0;
      next.disabled = picker.selectedIndex === rounds.length - 1;
    },
  };
}

function stepButton(run: RunDetail, event: StepEvidence, index: number, choose: () => void) {
  const item = button('', choose, 'event');
  item.id = `event-${index}`;
  item.append(
    dot(event),
    el('span', 'event-name', steps[event.stage]),
    el('small', 'muted', time(event.at, 'clock')),
  );
  const round = event.round ? `第 ${event.round} 轮 ` : '';
  item.setAttribute('aria-label', `${round}${steps[event.stage]}，${outcome(run, event)}`);
  return item;
}

export function timeline(run: RunDetail) {
  const history = run.history;
  if (!history) return el('p', 'muted', '本次执行暂时没有可用的时间线。');
  const events = history.events;
  const layout = el('section', 'timeline-layout');
  const log = el('div', 'timeline', el('h2', '', '执行时间线'));
  const live = el('div');
  live.setAttribute('aria-live', 'polite');
  const side = el('div', 'insights', live);
  layout.append(log, side);
  if (history.partial) log.append(el('p', 'warning', '历史记录不完整，仅显示能核对的步骤。'));
  const selected = initialStep(events, selectedEvents.get(run.id));
  const stepsByRound = groups(history);
  const rounds = stepsByRound.filter(group => group.round);
  const picker =
    rounds.length > 6 ? roundPicker(run, rounds, index => choose(index, 'picker')) : undefined;
  const chart = trend(run, index => choose(index, 'graph'));
  if (chart) side.append(chart.panel);
  const controls: HTMLButtonElement[] = [];
  const panels = new Map<number, HTMLElement>();
  let visible = events[selected]?.round ?? rounds.at(-1)?.round;
  function choose(index: number, source: 'event' | 'graph' | 'initial' | 'picker' = 'event') {
    const event = events[index];
    if (event && source !== 'initial') selectedEvents.set(run.id, event);
    visible = event?.round ?? visible;
    if (picker && visible) {
      picker.select(visible);
      for (const [round, panel] of panels) panel.hidden = round !== visible;
    }
    const target = controls[index];
    if (target) {
      const parent = target.closest('details');
      if (parent) parent.open = true;
      for (const item of controls) item.setAttribute('aria-pressed', String(item === target));
    }
    chart?.select(index);
    live.replaceChildren(evidence(run, event));
    if (source === 'graph' && target) {
      const context = matchMedia('(min-width:681px)').matches ? target : side;
      context.scrollIntoView({ block: 'nearest' });
    }
  }
  for (const group of stepsByRound) {
    let container: HTMLElement = log;
    if (group.round && picker) {
      if (!panels.size) log.append(picker.node);
      container = el('div', 'round-steps');
      panels.set(group.round, container);
      log.append(container);
    } else if (group.round) {
      const index = assessment(events, group);
      const section = el('details', 'round-group');
      section.id = `iteration-${group.round}`;
      section.setAttribute('name', 'round');
      const summary = el(
        'summary',
        '',
        icon('next', 15),
        el('strong', '', `第 ${group.round} 轮`),
        el('span', 'round-value', outcome(run, events[index]!)),
      );
      summary.onclick = event => {
        if (section.open) return;
        event.preventDefault();
        choose(index);
      };
      section.append(summary);
      container = section;
      log.append(section);
    }
    for (const index of group.indexes) {
      const item = stepButton(run, events[index]!, index, () => choose(index));
      controls[index] = item;
      container.append(item);
    }
  }
  if (inProgress(run))
    log.append(
      el(
        'div',
        'event current',
        el('span', 'node warning', icon('clock', 13)),
        run.decisionRecorded ? '待应用审批决定' : run.stage ? steps[run.stage] : description(run),
      ),
    );
  if (events.length === 0) log.append(el('p', 'muted', '尚无已提交的执行步骤。'));
  choose(selected, 'initial');
  return layout;
}
