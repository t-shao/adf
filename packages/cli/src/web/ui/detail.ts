import { outcome as deliveryOutcome } from '../../analysis/model.js';
import type { Dashboard, Output, RoundEvidence, RunDetail } from '../contracts.js';
import { agentPreview } from './approval.js';
import { badge, button, el, fold, icon, link, writeButton } from './elements.js';
import { type SendSuggestion, suggest, suggestionHistory } from './guidance.js';
import {
  baselineComparison,
  comparisonAvailable,
  description,
  goal,
  measure,
  metricName,
  roundLabel,
  selectedRound,
  time,
  title,
  workflowInfo,
} from './language.js';
import type { Family } from './lineage.js';
import type { OpenPreset } from './lists.js';
import { experience, experienceLink, records } from './records.js';
import { roundHistory, strategyNote } from './rounds.js';
import { fromHere } from './routes.js';
import type { Attachment } from './screen.js';
import { relations } from './tree.js';
import { runVisuals } from './visuals.js';

export interface Operations {
  start: OpenPreset;
  suggest: SendSuggestion;
  explore: (round: RoundEvidence) => void;
  diff: (before: string, after: string, title: string) => void;
  act: (choice: 'approve' | 'reject' | 'resume' | 'cancel') => void;
  download: (digest: string, name: string) => void;
  preview: (output: Output, name: string) => void;
}

function review(run: RunDetail, operations: Operations, data: Dashboard, preview?: Attachment) {
  const item = run.review;
  const artifact = item && 'artifact' in item && item.artifact;
  const request = item && 'request' in item ? item.request : undefined;
  const stage = run.activity;
  const caption =
    request?.title ??
    (!item ? '等待确认' : artifact ? '确认附件' : `允许助手${stage ?? '执行下一步'}吗？`);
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
    request ? '确认继续' : '允许本次操作',
    () => operations.act('approve'),
    'button primary',
    'check',
  );
  accept.disabled = Boolean(artifact && !preview?.ready);
  if (artifact && 'request' in item) {
    panel.append(el('div', 'artifact', item.request.detail));
    panel.append(el('div', 'artifact', preview?.text ?? '正在读取附件…'));
  } else if ('request' in item) {
    panel.append(el('div', 'artifact', item.request.detail));
  } else {
    panel.append(agentPreview(item.agent, run));
    if (run.guidance?.finalCall) {
      panel.append(
        el(
          'p',
          'muted',
          run.explore && run.history?.rounds?.length
            ? '这是最后一轮，输入已固定。也可以从下方任一轮单独探索。'
            : '这是最后一轮，输入已固定。',
        ),
      );
    }
  }
  const actions = el(
    'div',
    'actions',
    accept,
    writeButton('拒绝', () => operations.act('reject')),
    artifact &&
      button('下载附件', () => operations.download(artifact, '附件'), 'plain', 'download'),
  );
  panel.append(actions);
  return panel;
}

function delivery(run: RunDetail, operations: Operations, collapsed: boolean) {
  const unverified = deliveryOutcome(run) !== 'delivered';
  const section = collapsed
    ? fold(`交付文件 · ${run.outputs.length}`, 'files')
    : el(
        'section',
        'delivery',
        el('div', 'section-heading', el('h2', '', unverified ? '排查文件' : '交付文件')),
      );
  for (const output of run.outputs) {
    const report = output.kind === 'report';
    const candidate = unverified ? '未通过验证的候选文件' : '候选文件';
    const label =
      output.name ?? (report ? '评测报告' : output.kind === 'result' ? '最终结果' : candidate);
    const preview = button('预览', () => operations.preview(output, label), 'plain', 'preview');
    const download = button(
      '下载',
      () => operations.download(output.digest, label),
      collapsed || report || unverified ? 'button small' : 'button small primary',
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

function highlight(run: RunDetail, winner: RoundEvidence, ops: Operations) {
  const { baseline, candidate, round } = winner;
  const readings = baselineComparison(run);
  const missed = run.targetMet === false;
  const compare = baseline
    ? button(
        '对比基线',
        () => ops.diff(baseline, candidate, `基线与第 ${round} 轮`),
        'button primary',
        'code',
      )
    : button(
        '查看方案',
        () => ops.preview({ kind: 'candidate', digest: candidate }, '最佳方案'),
        'button primary',
        'preview',
      );
  return el(
    'section',
    'highlight',
    el(
      'div',
      'measure',
      el('strong', '', measure(run)),
      el('span', '', metricName(run)),
      el('span', 'muted', `交付第 ${round} 轮方案`),
    ),
    run.objective?.target !== undefined && el('p', 'muted', '目标', goal(run)),
    readings && el('p', 'highlight-comparison', readings),
    (!readings || missed) && el('p', 'muted', description(run)),
    strategyNote(winner),
    el(
      'div',
      'inline actions',
      compare,
      button('下载方案', () => ops.download(candidate, '最佳方案'), 'button', 'download'),
    ),
  );
}

function result(run: RunDetail, ops: Operations) {
  const content = el('div', 'outcome');
  if (run.objective && run.score !== undefined) {
    content.append(
      el(
        'div',
        'measure',
        el('span', 'muted', metricName(run)),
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
  artifact?: Attachment,
  fromResults = false,
  family?: Family,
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
    (dev || comparisonAvailable(data.runs)) &&
    run.phase !== 'unavailable' &&
    run.phase !== 'starting' &&
    data.runs.some(
      peer => peer.id !== run.id && Boolean(peer.recording) === Boolean(run.recording),
    ) &&
    !data.single
  )
    menu.append(link(fromHere(`compare/${run.id}`), 'button small', icon('compare', 16), '对比'));
  if (!running && data.access === 'write' && data.grants.run && preset?.revision)
    menu.append(
      writeButton('再运行一次', () => ops.start(preset), 'button small', 'refresh', 'start'),
    );
  const inbox = run.guidance;
  if (
    inbox &&
    !inbox.closed &&
    !inbox.finalCall &&
    data.access === 'write' &&
    data.grants.guidance
  ) {
    const label = run.phase === 'waiting_approval' ? '给后续调用建议' : '提供建议';
    menu.append(
      writeButton(label, () => suggest(inbox, run.workflow, ops.suggest), 'button small', 'plus'),
    );
  }
  if (run.canCancel && !run.phase.startsWith('cancel_'))
    menu.append(
      writeButton('停止任务', () => ops.act('cancel'), 'plain destructive', 'stop', 'cancel'),
    );
  const number = family?.rows.find(row => row.run.id === run.id)?.number;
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
          number && `运行 #${number}`,
          run.recording ? '外部记录 · 只读' : run.workflow && workflowInfo(run.workflow).name,
          roundLabel(run),
          run.registered
            ? `${time(run.registered, 'full')} 启动`
            : run.updated && `${time(run.updated, 'full')} 更新`,
          running && run.registered && run.updated && `${time(run.updated, 'clock')} 更新`,
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ),
    menu,
  );
  const page = el('div', dev ? 'run-page developer' : 'run-page', header);
  if (run.recording) {
    if (run.recording.note) page.append(el('p', '', run.recording.note));
    const chart = runVisuals(run);
    if (chart) page.append(chart.panel);
    return page;
  }
  const related = relations(run, family, fromResults);
  if (related && !data.single) page.append(related);
  const winner =
    !dev && run.objective && run.score !== undefined && run.outputs.length
      ? selectedRound(run)
      : undefined;
  const decision =
    run.phase === 'waiting_approval'
      ? review(run, ops, data, artifact)
      : winner
        ? highlight(run, winner, ops)
        : result(run, ops);
  const files = run.outputs.length ? delivery(run, ops, Boolean(winner)) : undefined;
  const chart = dev ? undefined : runVisuals(run);
  const history = roundHistory(run, ops, Boolean(winner), chart?.selectRound);
  if (dev) {
    page.append(decision);
    const visuals = runVisuals(run);
    if (visuals) page.append(visuals.panel);
    if (files) page.append(files);
    if (history) page.append(history);
    page.append(records(run));
  } else {
    if (run.history?.partial) page.append(el('p', 'warning', '进展仅显示有记录的步骤。'));
    const summary = el('div', '', decision, !winner && files);
    page.append(summary);
    if (chart) page.append(chart.panel);
    if (history) page.append(history);
    if (files && winner) page.append(files);
    if (run.memory)
      page.append(data.grants.memory ? experienceLink(run.memory, run.id) : experience(run.memory));
  }
  if (dev && run.memory && data.grants.memory)
    page.append(
      link(
        fromHere(`learning/all/${run.id}`),
        'button small',
        icon('history', 16),
        '查看经验内容与查阅记录',
      ),
    );
  if (inbox?.messages.length) page.append(suggestionHistory(inbox, run.workflow));
  return page;
}
