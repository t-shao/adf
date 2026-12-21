import type { Dashboard, Output, RoundEvidence, RunDetail, Stage } from '../contracts.js';
import { agentPreview } from './approval.js';
import { trend } from './chart.js';
import { badge, button, el, icon, link, writeButton } from './elements.js';
import { relatives } from './explore.js';
import { type SendSuggestion, suggest, suggestionHistory } from './guidance.js';
import {
  currentRound,
  description,
  goal,
  inProgress,
  measure,
  metricName,
  roundLabel,
  steps,
  time,
  title,
  workflowNames,
} from './language.js';
import type { OpenPreset } from './lists.js';
import { experience, records } from './records.js';
import { roundHistory } from './rounds.js';
import type { Diagnosis } from './screen.js';
import { timeline } from './timeline.js';

export interface Operations {
  start: OpenPreset;
  suggest: SendSuggestion;
  explore: (round: RoundEvidence) => void;
  diff: (before: string, after: string, title: string) => void;
  act: (choice: 'approve' | 'reject' | 'resume' | 'cancel') => void;
  download: (digest: string, name: string) => void;
  preview: (output: Output, name: string) => void;
}

export function stepState(run: RunDetail, stage: Stage) {
  if (inProgress(run) && run.stage === stage) return 'current';
  const events = run.history?.events;
  if (!events?.length) return 'future';
  const round = inProgress(run) ? currentRound(run) : (events.at(-1)?.round ?? run.iteration);
  const event = events.findLast(
    item => item.stage === stage && (!item.round || item.round === round),
  );
  if (!event) return 'future';
  if (stage === 'select' && run.phase === 'no_valid_candidate') return 'failed';
  // A delivered winner may come from an earlier round.
  if (
    stage === 'evaluate' &&
    run.outputs.length &&
    run.score !== undefined &&
    events.some(
      item => item.stage === stage && item.score === run.score && item.result === 'passed',
    )
  )
    return 'done';
  return ['failed', 'invalid', 'declined', 'aborted'].includes(event.result) ? 'failed' : 'done';
}

function progress(run: RunDetail) {
  const order: Stage[] =
    run.workflow === 'compiler-opt'
      ? ['prepare', 'generate', 'evaluate', 'select', 'consume']
      : ['reproduce', 'diagnose', 'review', 'fix', 'verify'];
  const track = el('ol', 'progress');
  track.setAttribute('aria-label', '执行进展');
  for (const stage of order) {
    const state = stepState(run, stage);
    const name = stage === 'prepare' && run.origin?.mode === 'state' ? '沿用基线' : steps[stage];
    const node = el(
      'li',
      state,
      el(
        'span',
        'step-dot',
        state === 'done' ? icon('check', 13) : state === 'failed' ? icon('close', 13) : undefined,
      ),
      name,
    );
    const labels = { done: '已完成', current: '当前步骤', failed: '未通过', future: '未完成' };
    node.setAttribute('aria-label', `${name}，${labels[state]}`);
    if (state === 'current') node.setAttribute('aria-current', 'step');
    track.append(node);
  }
  return track;
}

function review(run: RunDetail, operations: Operations, data: Dashboard, preview?: Diagnosis) {
  const item = run.review;
  const diagnosis = item && 'diagnosis' in item;
  const caption = run.stage === 'review' ? '确认诊断结果' : '确认助手操作';
  const panel = el('section', 'review', el('h2', '', caption));
  if (!item) {
    const blocked = data.access === 'busy' && data.grants.decide;
    const reason = blocked
      ? '审批暂时锁定，恢复后可在这里核对内容。'
      : data.grants.decide
        ? '暂时无法核对审批内容。请刷新后再试。'
        : '本次会话未获审批权限。请从已授权的本机工作台核对请求。';
    panel.append(el('p', 'muted', reason));
    return panel;
  }
  const accept = writeButton(
    diagnosis ? '确认并修复' : '允许本次操作',
    () => operations.act('approve'),
    'button primary',
    'check',
  );
  accept.disabled = Boolean(diagnosis && !preview?.ready);
  if (diagnosis) {
    panel.append(el('div', 'diagnosis', preview?.text ?? '正在读取诊断内容…'));
  } else {
    panel.append(el('p', '', description(run)), agentPreview(item.agent));
  }
  const actions = el(
    'div',
    'actions',
    accept,
    writeButton('拒绝', () => operations.act('reject')),
    diagnosis &&
      button('下载诊断', () => operations.download(item.diagnosis, '诊断'), 'plain', 'download'),
  );
  panel.append(actions);
  return panel;
}

function delivery(run: RunDetail, operations: Operations) {
  const unverified = run.workflow === 'bug-triage' && run.phase !== 'verified';
  const section = el(
    'section',
    'delivery',
    el('div', 'section-heading', el('h2', '', unverified ? '排查文件' : '交付文件')),
  );
  for (const output of run.outputs) {
    const report = output.kind === 'report';
    const candidate =
      run.workflow === 'compiler-opt'
        ? '最佳方案'
        : run.phase === 'verified'
          ? '修复文件'
          : '未通过验证的候选文件';
    const label = report ? '评测报告' : output.kind === 'result' ? '最终结果' : candidate;
    const preview = button('预览', () => operations.preview(output, label), 'plain', 'preview');
    const download = button(
      '下载',
      () => operations.download(output.digest, label),
      report || unverified ? 'button small' : 'button small primary',
      'download',
    );
    preview.setAttribute('aria-label', `预览${label}`);
    download.setAttribute('aria-label', `下载${label}`);
    section.append(
      el('div', 'output-row', icon('file', 21), el('strong', 'grow', label), preview, download),
    );
  }
  return section;
}

function result(run: RunDetail, ops: Operations) {
  const content = el('div', 'outcome');
  if (run.objective && run.score !== undefined) {
    content.append(
      el(
        'div',
        'measure',
        el('span', 'muted', `最佳${metricName(run)}`),
        el('strong', '', measure(run)),
        el('span', 'muted', run.objective.target === undefined ? goal(run) : `目标${goal(run)}`),
      ),
    );
  }
  content.append(el('p', '', description(run)));
  if (run.canResume)
    content.append(writeButton('继续运行', () => ops.act('resume'), 'button primary', 'play'));
  if ((run.phase === 'cancel_needs_recovery' || run.phase === 'cancel_requested') && run.canCancel)
    content.append(
      writeButton('继续停止任务', () => ops.act('cancel'), 'button', 'refresh', 'cancel'),
    );
  return content;
}

export function runPage(
  run: RunDetail,
  data: Dashboard,
  dev: boolean,
  ops: Operations,
  diagnosis?: Diagnosis,
) {
  const menu = el('div', 'inline');
  const running = [
    'starting',
    'unavailable',
    'interrupted',
    'pending',
    'cancel_requested',
    'publishing',
    'waiting_approval',
    'uncertain',
    'cancel_needs_recovery',
  ].includes(run.phase);
  const preset = data.presets.find(entry => entry.name === run.profile);
  if (
    dev &&
    run.phase !== 'unavailable' &&
    run.phase !== 'starting' &&
    data.runs.length > 1 &&
    !data.single
  )
    menu.append(link(`compare/${run.id}`, 'button small', icon('compare', 16), '对比'));
  if (!running && data.access === 'write' && data.grants.run && preset?.revision)
    menu.append(
      writeButton('再运行一次', () => ops.start(preset), 'button small', 'refresh', 'start'),
    );
  const inbox = run.guidance;
  if (inbox && !inbox.closed && data.access === 'write' && data.grants.guidance)
    menu.append(button('提供建议', () => suggest(inbox, ops.suggest), 'button small', 'plus'));
  if (run.canCancel && !run.phase.startsWith('cancel_'))
    menu.append(
      writeButton('停止任务', () => ops.act('cancel'), 'plain destructive', 'stop', 'cancel'),
    );
  const header = el(
    'div',
    'detail-header',
    el(
      'div',
      'grow',
      el('div', 'inline', el('h1', '', title(run)), badge(run)),
      el(
        'p',
        'metadata',
        [
          run.workflow && workflowNames[run.workflow],
          roundLabel(run),
          run.updated && `${time(run.updated, 'full')} 更新`,
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ),
    menu,
  );
  const page = el('div', dev ? 'run-page developer' : 'run-page', header);
  const related = relatives(run, data);
  if (related) page.append(related);
  const decision =
    run.phase === 'waiting_approval' ? review(run, ops, data, diagnosis) : result(run, ops);
  const files = run.outputs.length ? delivery(run, ops) : undefined;
  const history = roundHistory(run, ops);
  if (dev) {
    page.append(decision);
    if (run.history) page.append(timeline(run));
    if (files) page.append(files);
    if (history) page.append(history);
    page.append(records(run));
  } else {
    if (run.history && run.workflow && (run.history.events.length || inProgress(run)))
      page.append(progress(run));
    if (run.history?.partial) page.append(el('p', 'warning', '进展仅显示有记录的步骤。'));
    const chart = trend(run);
    const summary = el('div', '', decision, files);
    if (chart && files) page.append(el('div', 'daily-result', summary, chart.panel));
    else {
      page.append(summary);
      if (chart) page.append(chart.panel);
    }
    if (history) page.append(history);
    if (run.memory) page.append(experience(run.memory));
  }
  if (run.memory && data.grants.memory)
    page.append(
      link(`learning/all/${run.id}`, 'button small', icon('history', 16), '追溯经验与反馈'),
    );
  if (inbox?.messages.length) page.append(suggestionHistory(inbox));
  return page;
}
