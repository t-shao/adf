import { outcome as deliveryOutcome } from '../../analysis/model.js';
import type { Phase, RunDetail, RunSummary, Stage } from '../contracts.js';

export const percent = new Intl.NumberFormat('zh-CN', {
  style: 'percent',
  maximumFractionDigits: 1,
});
export function averageChange(gain: number) {
  if (gain === 0) return '平均持平';
  return `平均${gain > 0 ? '改善' : '下降'} ${percent.format(Math.abs(gain))}`;
}

// Localized display hints only. Unknown workflows keep their owner-supplied identity.
export function workflowInfo(id?: string): {
  name: string;
  icon: 'opt' | 'fix' | 'file';
  stages: Stage[];
  diagnosis?: boolean;
} {
  if (id === 'compiler-opt')
    return {
      name: '程序优化',
      icon: 'opt',
      stages: ['prepare', 'generate', 'evaluate', 'select', 'consume'],
    };
  if (id === 'bug-triage')
    return {
      name: '问题修复',
      icon: 'fix',
      stages: ['reproduce', 'diagnose', 'review', 'fix', 'verify'],
      diagnosis: true,
    };
  return { name: id || '任务详情', icon: 'file', stages: [] };
}

export const steps = {
  reproduce: '复现问题',
  diagnose: '分析原因',
  review: '确认诊断',
  fix: '生成修复',
  verify: '验证修复',
  prepare: '准备基线',
  generate: '生成方案',
  evaluate: '评测方案',
  select: '选择最优',
  consume: '交付结果',
} satisfies Record<Stage, string>;

export const phases = {
  waiting_approval: ['待确认', 'wait'],
  pending: ['进行中', 'live'],
  starting: ['正在启动', 'live'],
  publishing: ['交付中', 'live'],
  verified: ['验证通过', 'good'],
  target_met: ['已达目标', 'good'],
  budget_exhausted: ['轮次用完', 'neutral'],
  no_valid_candidate: ['未通过验证', 'bad'],
  rejected: ['已拒绝', 'neutral'],
  aborted: ['已中止', 'bad'],
  interrupted: ['待继续', 'wait'],
  uncertain: ['待核实', 'wait'],
  cancel_requested: ['正在停止', 'live'],
  cancel_needs_recovery: ['待核实停止', 'wait'],
  cancelled: ['已停止', 'neutral'],
  unavailable: ['暂不可用', 'bad'],
} satisfies Record<Phase, [string, string]>;

export function title(run: RunSummary) {
  return run.title || workflowInfo(run.workflow).name;
}

export function phaseName(run: RunSummary) {
  if (run.phase === 'budget_exhausted')
    return deliveryOutcome(run) !== 'delivered'
      ? '未通过验证'
      : run.objective?.target === undefined
        ? run.metadata
          ? '已交付'
          : '已完成'
        : '未达目标';
  return phases[run.phase][0];
}

export function tone(run: RunSummary) {
  if (run.phase === 'budget_exhausted') {
    if (deliveryOutcome(run) !== 'delivered') return 'bad';
    return run.objective?.target === undefined ? 'good' : 'short';
  }
  return phases[run.phase][1];
}

export function needsAttention(run: RunSummary) {
  return tone(run) === 'wait';
}

export function metricName(run: RunSummary) {
  const metric = run.objective?.metric;
  if (metric && run.labels?.[metric]) return run.labels[metric].label;
  return metric === 'bytes' ? '文件大小' : (metric ?? '评测值');
}

const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const small = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 3 });
export function number(value: number) {
  return (Math.abs(value) < 1 ? small : decimal).format(value);
}

function withUnit(run: RunSummary, text: string, metric = run.objective?.metric) {
  const unit = run.labels?.[metric ?? '']?.unit;
  if (unit) return text + (unit === '%' ? '%' : ` ${unit}`);
  return text + (metric === 'bytes' ? ' 字节' : '');
}

export function measure(run: RunSummary, value = run.score) {
  return value === undefined ? '暂无成绩' : withUnit(run, number(value));
}

/** Pair only metrics explicitly related by the workflow in the same report. */
export function baselineComparison(run: RunSummary) {
  const labels = run.labels;
  const values = run.metrics;
  if (!labels || !values) return;
  const pairs = Object.entries(labels).filter(
    ([name, field]) =>
      field.baseline &&
      field.baseline !== name &&
      Number.isFinite(values[name]) &&
      Number.isFinite(values[field.baseline]),
  );
  const pair =
    pairs.find(([name]) => name === run.objective?.metric) ??
    (pairs.length === 1 ? pairs[0] : undefined);
  if (!pair) return;
  function reading(key: string) {
    return `${labels?.[key]?.label ?? key} ${withUnit(run, number(values![key]!), key)}`;
  }
  return `${reading(pair[1].baseline!)} → ${reading(pair[0])}`;
}

export function goal(run: RunSummary) {
  const objective = run.objective;
  if (!objective) return '';
  const lower = objective.direction === 'minimize';
  if (objective.target === undefined) return lower ? '越低越好' : '越高越好';
  return (lower ? '不超过 ' : '不低于 ') + withUnit(run, String(objective.target));
}

const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const dayFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function time(iso?: string, format: 'day' | 'clock' | 'full' = 'day') {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '时间未知';
  const instant = new Date(iso);
  const clock = clockFormat.format(instant);
  if (format === 'clock') return clock;
  const today = new Date();
  const date = instant.getFullYear() === today.getFullYear() ? dayFormat : dateFormat;
  const day = instant.toDateString() === today.toDateString() ? '今天' : date.format(instant);
  return [day, format === 'full' ? clock : clock.slice(0, 5)].join(' ');
}

export function inProgress(run: RunSummary) {
  return ['waiting_approval', 'pending', 'interrupted', 'uncertain', 'publishing'].includes(
    run.phase,
  );
}

/** Generation and repair increment the completed round count only when the node returns. */
export function currentRound(run: RunSummary) {
  const generating = run.stage === 'fix' || run.stage === 'generate';
  if (generating && inProgress(run)) return (run.iteration ?? 0) + 1;
  return run.iteration;
}

export function roundLabel(run: RunSummary) {
  if (!run.limit) return '';
  const round = currentRound(run);
  if (!round) return `最多尝试 ${run.limit} 轮`;
  return `轮次 ${round} / ${run.limit}`;
}

export function changeInScore(run: RunSummary, delta: number, baseline?: number) {
  const relative =
    baseline && baseline > 0 && run.score !== undefined && run.score >= 0
      ? Math.abs(delta) / baseline
      : undefined;
  const percent =
    relative && relative >= 0.001 && Number.isFinite(relative)
      ? `（${relative.toLocaleString('zh-CN', { style: 'percent', maximumFractionDigits: run.labels ? 2 : 1 })}）`
      : '';
  return `${metricName(run)}${delta < 0 ? '减少' : '增加'} ${measure(run, Math.abs(delta))}${percent}`;
}

/** Only identify a winning round when the published file confirms it. */
export function selectedRound(run: RunDetail) {
  if (run.history?.partial) return;
  const last = run.history?.rounds?.findLast(round => round.selected);
  if (last?.verdict !== 'passed') return;
  if (!run.outputs.length) return inProgress(run) ? last : undefined;
  if (deliveryOutcome(run) !== 'delivered') return;
  if (run.outputs.some(output => output.kind === 'candidate' && output.digest === last.candidate))
    return last;
}

export function inheritedWinner(run: RunSummary & Pick<RunDetail, 'history'>) {
  return (
    run.origin?.mode === 'state' &&
    !run.history?.partial &&
    run.history?.rounds?.length &&
    !run.history.rounds.some(round => round.selected) &&
    run.score !== undefined
  );
}

function completedOptimization(run: RunSummary & Pick<RunDetail, 'history'>) {
  const { score, objective, history } = run;
  if (inheritedWinner(run)) return '新增轮次没有取得更好的结果，已交付原运行当时的最佳方案。';
  if (run.phase === 'budget_exhausted' && objective?.target !== undefined) {
    const lower = objective.direction === 'minimize';
    const gap =
      score === undefined ? undefined : lower ? score - objective.target : objective.target - score;
    if (gap !== undefined && gap > 0 && Number.isFinite(gap))
      return `已用完全部轮次。最佳方案通过验证，达到目标还需${lower ? '减少' : '增加'} ${measure(run, gap)}。`;
    return '已用完全部轮次。最佳方案通过了验证，仍未达到目标。';
  }
  const name = objective?.metric;
  const baselineName = name && run.labels?.[name]?.baseline;
  if (baselineName && score !== undefined) {
    const baseline = run.metrics?.[baselineName];
    if (baseline !== undefined && Number.isFinite(score - baseline)) {
      if (score === baseline) return '最佳方案通过验证，与原始输入的评测结果相同。';
      return `最佳方案通过验证。与原始输入相比，${changeInScore(run, score - baseline, baseline)}。`;
    }
    return '最佳方案通过验证，缺少原始输入的评测数据。';
  }
  const first = history?.events.find(
    event => event.round === 1 && event.stage === 'evaluate' && event.result === 'passed',
  );
  if (!history?.partial && score !== undefined && first?.score !== undefined) {
    const delta = score - first.score;
    if (delta && Number.isFinite(delta))
      return `最佳方案通过验证。与首轮相比，${changeInScore(run, delta, first.score)}。`;
  }
  return run.phase === 'target_met'
    ? `${metricName(run)}已达到目标，最佳方案通过了验证。`
    : '已完成全部轮次，保留通过验证的最优方案。';
}

export function description(run: RunSummary & Pick<RunDetail, 'history'>) {
  const stage = run.stage ? steps[run.stage] : '';
  switch (run.phase) {
    case 'waiting_approval':
      return run.stage === 'review'
        ? '诊断已完成，确认后开始修复。'
        : `请确认是否允许助手执行「${stage || '下一步'}」。`;
    case 'pending':
      return stage ? `当前步骤为「${stage}」。` : '已接收任务，等待下一步结果。';
    case 'starting':
      return '已接收任务，正在准备运行环境。';
    case 'publishing':
      return '已选出最佳方案，正在生成交付文件。';
    case 'verified':
      return workflowInfo(run.workflow).diagnosis
        ? `第 ${run.iteration ?? 1} 轮修复已通过验证，可以下载修复文件。`
        : '结果已通过验证。';
    case 'target_met':
    case 'budget_exhausted':
      if (deliveryOutcome(run) !== 'delivered') return '已用完全部轮次，没有通过验证的交付成果。';
      return run.objective ? completedOptimization(run) : '已交付通过验证的成果。';
    case 'no_valid_candidate':
      return '所有方案均未通过验证或缺少有效成绩，没有可交付的结果。';
    case 'rejected':
      return stage ? `「${stage}」未获批准，本次运行已结束。` : '本次请求未获批准，任务已结束。';
    case 'aborted':
      return '流程已中止，验证没有完成。可以查看执行记录，排查原因后再试。';
    case 'interrupted':
      if (run.decisionRecorded)
        return '已记录审批决定，后续步骤尚未完成。核对执行记录后可继续，无需重复审批。';
      return stage
        ? `流程停在「${stage}」。请先核对已执行的操作，再决定是否继续。`
        : '流程暂未推进，请核对最近的执行记录。';
    case 'uncertain':
      return '尚未确认上一步的执行结果。请在本机核对进程与回执，避免重复执行。';
    case 'cancel_requested':
      return '已发出停止请求。如果状态长期未更新，可再次请求停止。';
    case 'cancel_needs_recovery':
      return '部分进程还未确认结束。请继续停止任务，确认前请勿使用结果。';
    case 'cancelled':
      return '任务已停止。已完成的外部操作不会自动撤销。';
    case 'unavailable':
      return run.missingState
        ? '已登记任务，但未找到运行记录。请先在本机核对预设、输入和执行权限，确认后再新建任务。'
        : '暂时无法读取任务。请刷新，若仍不可用，请在本机核对权限和已保存的运行记录。';
  }
}

export function outcome(run: RunSummary) {
  if (run.objective && deliveryOutcome(run) === 'delivered')
    return `${metricName(run)} ${measure(run)}`;
  if (run.phase === 'verified')
    return workflowInfo(run.workflow).diagnosis ? `第 ${run.iteration} 轮修复通过` : '已通过验证';
  if (run.phase === 'budget_exhausted')
    return deliveryOutcome(run) === 'delivered' ? '已交付' : '未通过验证';
  if (run.phase === 'rejected') return '未继续执行';
  if (run.phase === 'interrupted' && run.decisionRecorded) return '已保存审批决定';
  if (run.phase === 'unavailable') return run.missingState ? '缺少运行记录' : '请核对本机配置';
  if (run.phase === 'no_valid_candidate') return '无可用方案';
  if (run.phase === 'cancelled') return '已结束执行';
  if (run.phase === 'cancel_requested') return '等待进程结束';
  if (run.phase === 'cancel_needs_recovery') return '请核对停止进度';
  if (run.phase === 'starting') return '准备运行环境';
  if (run.phase === 'aborted') return '请查看执行记录';
  if (run.phase === 'uncertain') return '请核实执行结果';
  if (run.stage && ['pending', 'waiting_approval', 'interrupted', 'publishing'].includes(run.phase))
    return steps[run.stage];
  return '—';
}
