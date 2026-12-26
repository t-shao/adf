import { baseView, inView, outcome, query, type View } from '../../analysis/model.js';
import type { Dashboard, RunSummary } from '../contracts.js';
import { el, icon, link } from './elements.js';
import { measure, metricName, phaseName, steps, time } from './language.js';

import { fromHere } from './routes.js';

function canAct(run: RunSummary, data: Dashboard) {
  if (data.access !== 'write') return false;
  return (
    (run.phase === 'waiting_approval' && data.grants.decide) ||
    (run.phase === 'interrupted' && data.grants.resume) ||
    (run.phase === 'cancel_needs_recovery' && data.grants.cancel)
  );
}

function nextStep(run: RunSummary, data: Dashboard) {
  const write = data.access === 'write';
  const stage = run.activity ?? (run.stage && steps[run.stage]);
  const state = outcome(run);
  if (run.phase === 'waiting_approval') {
    const reason =
      run.stage === 'review' ? '诊断已完成，等待确认后修复' : `${stage ?? '下一步'}前需要确认`;
    return { reason, action: write && data.grants.decide ? '查看请求' : '查看详情' };
  }
  if (run.phase === 'interrupted' && write && data.grants.resume)
    return { reason: '运行中断，可从上次进度继续', action: '查看进度' };
  if (state === 'running')
    return { reason: stage ? `正在${stage}` : phaseName(run), action: '查看进展' };
  if (state === 'delivered') {
    const metric =
      run.score !== undefined && run.objective ? ` · ${metricName(run)} ${measure(run)}` : '';
    return { reason: `最近交付${metric}`, action: '查看成果' };
  }
  return { reason: phaseName(run), action: '查看详情' };
}

/** The overview covers the saved view. Search and status filters only narrow the list below. */
export function overview(data: Dashboard, view: View) {
  // Read-only recordings have no delivery lifecycle in this workspace.
  const native = data.runs.filter(run => !run.recording);
  const { summary } = query(native, view, 0, 0);
  const grouped = Boolean(view.groupBy.length && summary.tasks && !summary.ungrouped);
  const total = grouped ? summary.tasks : summary.runs;
  const delivered = grouped ? summary.deliveredTasks : summary.delivered;
  const visible = native.filter(run => inView(run, view));
  const outside = data.runs.filter(
    run => inView(run, baseView) && !inView(run, view) && outcome(run) === 'attention',
  );
  // The dashboard orders runs by update time. Never rank results across unrelated inputs.
  const pending = visible.filter(run => outcome(run) === 'attention');
  const next =
    pending.find(run => canAct(run, data)) ??
    outside.find(run => canAct(run, data)) ??
    pending[0] ??
    outside[0] ??
    visible.find(run => outcome(run) === 'running') ??
    visible.find(run => outcome(run) === 'delivered') ??
    visible[0];
  const focus = next && {
    run: next,
    state: outcome(next),
    outside: outside.includes(next),
    ...nextStep(next, data),
  };
  return { summary, total, delivered, grouped, focus, outside };
}

export function progressOverview(
  data: ReturnType<typeof overview>,
  name: (run: RunSummary) => string,
) {
  const { summary, total, delivered, grouped, focus, outside } = data;
  if (!total && !focus) return;
  const progress = el('progress');
  progress.max = total || 1;
  progress.value = delivered;
  progress.setAttribute('aria-label', grouped ? '任务交付进度' : '运行交付进度');
  const caption = grouped ? `${total} 项任务` : `${total} 次运行`;
  const stats = el(
    'div',
    'completion',
    el(
      'div',
      'completion-heading',
      el('strong', '', grouped ? `已交付 ${delivered} 项任务` : `已交付 ${delivered} 次`),
      el('span', 'muted', '共 ', caption),
    ),
    progress,
    el(
      'p',
      'muted',
      [
        grouped && `${summary.runs} 次运行`,
        summary.attention && `${summary.attention} 次需处理`,
        summary.latest && `${time(summary.latest)} 更新`,
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  );
  const panel = el('div', 'orientation', total > 0 && stats);
  if (focus) {
    const pending = focus.state === 'attention';
    const reason = focus.outside ? `当前视图之外 · ${focus.reason}` : focus.reason;
    const item = link(
      fromHere(`results/${focus.run.id}`),
      `focus-row ${focus.state}`,
      icon(pending ? 'clock' : focus.state === 'delivered' ? 'check' : 'history', 21),
      el('div', 'grow', el('strong', '', name(focus.run)), el('p', '', reason)),
      el('span', pending ? 'button primary' : 'text-link', focus.action, icon('arrow', 16)),
    );
    item.id = 'next-action';
    item.title = name(focus.run);
    panel.append(item);
  }
  if (outside[0] && !focus?.outside) {
    stats.append(
      link(
        fromHere(`results/${outside[0].id}`),
        'view-pending',
        `视图外另有 ${outside.length} 次运行需处理`,
        icon('next', 14),
      ),
    );
  }
  return panel;
}
