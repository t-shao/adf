import type { Experience, RunDetail } from '../contracts.js';
import { el, fold } from './elements.js';
import { steps } from './language.js';

type Activity = Experience['roles'][number];

function count(value: number | undefined, unit: string) {
  return value === undefined ? '未知' : `${value} ${unit}`;
}

export function activitySummary(memory: Experience) {
  if (memory.partial) return '仅有部分记录';
  const { roles } = memory;
  if (!roles.length || roles.some(role => role.reads === undefined || role.feedback === undefined))
    return '使用量未知';
  const reads = roles.reduce((total, role) => total + role.reads!, 0);
  const feedback = roles.reduce((total, role) => total + role.feedback!, 0);
  return `读取 ${reads} 次 · 反馈 ${feedback} 条`;
}

const labels = {
  local: '本地检索',
  provider: '扩展检索',
  fallback: '扩展检索不可用，已使用本地记录',
};

function activityReport(activity: Activity, developer: boolean) {
  const stage = steps[activity.role as keyof typeof steps] ?? activity.role;
  const detail = el(
    'div',
    'activity',
    el('h3', '', stage, el('span', 'muted', labels[activity.retrieval])),
    el(
      'dl',
      'activity-counts',
      el('div', '', el('dt', '', '可查经验'), el('dd', '', count(activity.entries, '条'))),
      el('div', '', el('dt', '', '读取详情'), el('dd', '', count(activity.reads, '次'))),
      el('div', '', el('dt', '', '记录反馈'), el('dd', '', count(activity.feedback, '条'))),
    ),
  );
  if (activity.uncertain)
    detail.append(el('p', 'warning', `其中 ${activity.uncertain} 条反馈在写入时尚未确认同步。`));
  if (activity.refused)
    detail.append(el('p', 'warning', `另有 ${activity.refused} 次查询未获允许。`));
  if (!developer) return detail;
  if (activity.entries)
    detail.append(
      el(
        'p',
        'muted',
        `经验中包含 ${activity.suggestions} 条建议、${activity.corrections} 条用户纠正。`,
      ),
    );
  if (activity.sessions && activity.queried !== undefined)
    detail.append(
      el(
        'p',
        'muted',
        `共开启 ${activity.sessions} 次查询会话，其中 ${activity.queried} 次读到了详情。`,
      ),
    );
  const counts = activity.selection;
  if (counts && activity.retrieval === 'provider')
    detail.append(
      el(
        'p',
        'muted',
        `扩展检索返回 ${counts.returned} 条，无效 ${counts.invalid} 条，来源未核实 ${counts.unverified} 条。`,
      ),
    );
  return detail;
}

export function experience(memory: Experience, developer = false) {
  const label = el(
    'span',
    'activity-label',
    el('span', '', '经验使用'),
    el('span', 'muted', activitySummary(memory)),
  );
  const details = fold(label, 'memory');
  if (memory.partial) details.append(el('p', 'warning', '记录不完整，以下仅显示已记录的数量。'));
  for (const activity of memory.roles) details.append(activityReport(activity, developer));
  details.append(
    el('p', 'muted', '读取记录只表示助手获得了详情，无法据此判断是否采纳或产生收益。'),
  );
  return details;
}

export function records(run: RunDetail) {
  const section = el('section', 'records');
  if (run.memory) section.append(experience(run.memory, true));
  if (run.releases) {
    const pins = fold('本次固定的版本', 'versions');
    pins.append(el('p', 'muted', '指令按启动时的版本执行，新增经验不会直接改写已发布的指令。'));
    for (const [role, version] of Object.entries(run.releases))
      pins.append(
        el('p', '', steps[role as keyof typeof steps] ?? role, ' · ', el('code', '', version)),
      );
    section.append(pins);
  }
  if (run.executions?.entries.length) {
    const map: Record<string, string> = {
      completed: '已有回执',
      not_confirmed: '结果待确认',
      needs_recovery: '需核实',
      failed: '失败',
      stopped: '已停止',
    };
    const counts = new Map<string, number>();
    for (const entry of run.executions.entries) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    section.append(
      fold(
        '执行回执',
        'receipts',
        el(
          'p',
          '',
          Array.from(counts, ([key, value]) => `${map[key] ?? '未知'} ${value} 次`).join(' · '),
        ),
        el(
          'p',
          'muted',
          `${run.executions.truncated ? '仅汇总最近 20 次。' : ''}回执记录进程的执行情况，任务结果以验证和交付状态为准。`,
        ),
      ),
    );
  }
  return section;
}
