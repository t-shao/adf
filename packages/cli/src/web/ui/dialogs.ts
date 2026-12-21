import type { Dashboard, Preset, RunDetail } from '../contracts.js';
import { button, el, fact, fold, iconButton } from './elements.js';
import { fileContents } from './files.js';
import {
  goal,
  inheritedWinner,
  measure,
  metricName,
  phaseName,
  workflowNames,
} from './language.js';
import { presetList } from './lists.js';

type Guard = (data: Dashboard, run?: RunDetail) => boolean;
let guard: Guard | undefined;

export function closeStaleDialog(data: Dashboard, run?: RunDetail) {
  if (!guard || guard(data, run) || !document.querySelector('dialog[open]')) return false;
  dismiss();
  return true;
}

export function dismiss() {
  guard = undefined;
  const current = document.querySelector('dialog');
  current?.close();
  current?.remove();
}

export function show(title: string, ...content: HTMLElement[]) {
  dismiss();
  const heading = el('h2', '', title);
  heading.id = 'dialog-title';
  const dialog = el(
    'dialog',
    '',
    el('div', 'dialog-header', heading, iconButton('关闭', 'close', dismiss)),
    ...content,
  );
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.onclose = () => {
    if (dialog.isConnected) guard = undefined;
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function choosePreset(
  data: Dashboard,
  run: (preset: Preset) => void,
  preset?: Preset,
  retry = false,
  returnToList?: () => void,
) {
  if (!preset) {
    const list = data.presets.length
      ? presetList(data.presets, item => choosePreset(data, run, item, false, display), true, true)
      : el('p', '', '请先在本机登记预设。');
    function display() {
      show('新建任务', el('p', 'muted', '选择预设，使用本机已配置的输入和执行规则。'), list);
      list.querySelector('input')?.focus({ preventScroll: true });
      guard = view =>
        view.access === 'write' &&
        view.grants.run &&
        view.presets.every(item =>
          data.presets.some(old => old.name === item.name && old.revision === item.revision),
        ) &&
        view.presets.length === data.presets.length;
    }
    display();
    return;
  }
  if (!preset.workflow || !preset.revision) return;
  const back = button(returnToList ? '上一步' : '取消', returnToList ?? dismiss);
  const start = button(
    '开始运行',
    () => {
      dismiss();
      run(preset);
    },
    'button primary',
    'play',
  );
  const panel = el(
    'div',
    'confirm-content',
    el('h3', '', preset.title),
    el('p', '', preset.description),
    fact('任务类型', workflowNames[preset.workflow]),
    fact('输入', preset.input === 'file' ? '本机登记的文件' : '预设中的固定内容'),
    fact('尝试上限', `${preset.limit} 轮`),
    preset.memory && fact('经验', '启动时选取，运行中保持不变'),
    preset.pinned && fact('指令版本', '使用预设指定的已发布版本'),
    fact(
      '所需确认',
      preset.agent
        ? preset.workflow === 'bug-triage'
          ? '确认助手操作和诊断'
          : '每次调用助手时确认'
        : preset.workflow === 'bug-triage'
          ? '修复前确认诊断'
          : '无需额外确认',
    ),
    el(
      'p',
      'muted',
      retry ? '将用当前预设和输入独立运行，原有结果会保留。' : '启动后，已获授权的步骤会直接执行。',
    ),
  );
  show(retry ? '再运行一次' : '确认任务', panel, el('div', 'dialog-actions', back, start));
  guard = view =>
    view.access === 'write' &&
    view.grants.run &&
    view.presets.some(item => item.name === preset.name && item.revision === preset.revision);
}

export function confirmAction(
  run: RunDetail,
  choice: 'reject' | 'cancel' | 'resume',
  act: () => void,
) {
  const copy = {
    reject: ['拒绝本次请求？', '拒绝后将结束本次运行，当前请求不会执行。', '确认拒绝'],
    cancel: run.phase.startsWith('cancel_')
      ? [
          '继续停止任务？',
          '之前的停止请求还没有确认完成。将重新核对剩余进程，并请求结束仍在执行的任务。',
          '继续停止',
        ]
      : [
          '停止本次任务？',
          '将停止后续步骤并请求结束当前进程。已有的外部操作不会自动撤销。',
          '确认停止',
        ],
    resume: [
      '继续本次运行？',
      run.decisionRecorded
        ? '将按已保存的审批决定继续处理，不会重新审批。'
        : '将核对之前的执行记录，并从中断处继续。请先确认上一步的执行情况。',
      '确认继续',
    ],
  }[choice]!;
  show(
    copy[0]!,
    el('p', '', copy[1]),
    el(
      'div',
      'dialog-actions',
      button('返回', dismiss),
      button(
        copy[2]!,
        () => {
          dismiss();
          act();
        },
        choice === 'resume' ? 'button primary' : 'button danger',
      ),
    ),
  );
  guard = (data, current) => {
    if (data.access !== 'write' || current?.id !== run.id) return false;
    if (choice === 'cancel') return current.canCancel;
    if (choice === 'resume') return current.canResume;
    return Boolean(current.review && current.review.approval === run.review?.approval);
  };
}

function reportPreview(run: RunDetail, text: string) {
  const best =
    run.history?.partial || inheritedWinner(run)
      ? undefined
      : run.history?.events.find(event => event.stage === 'evaluate' && event.score === run.score);
  const details = el(
    'div',
    'report',
    el('h3', '', '最佳方案通过验证'),
    fact('任务结果', phaseName(run)),
    best?.round && fact('首次取得最佳成绩', `第 ${best.round} 轮`),
    fact(metricName(run), measure(run)),
    fact('目标', goal(run)),
    fold('查看报告原文', 'report-source', el('pre', 'preview-file', text)),
  );
  return details;
}

export function previewFile(
  label: string,
  text: string | undefined,
  size: number,
  save: () => void,
  report?: RunDetail,
) {
  const panel = show(
    label,
    report && text ? reportPreview(report, text) : fileContents(text, size),
    el('div', 'dialog-actions', button('下载文件', save, 'button primary', 'download')),
  );
  panel.classList.add('wide');
}

export function help(data: Dashboard) {
  const grants = data.grants;
  const allowed = [
    grants.run && '启动',
    grants.views && '保存视图',
    grants.guidance && '发送建议',
    grants.explore && '创建探索分支',
    grants.decide && '审批',
    grants.resume && '继续',
    grants.cancel && '停止',
  ].filter(Boolean);
  show(
    '使用工作台',
    el(
      'div',
      'help-text',
      el('h3', '', '跟进任务'),
      el(
        'p',
        '',
        data.single
          ? '当前只打开了一次运行。请使用本机工作区入口浏览预设和历史。'
          : '从预设启动任务，在「待我处理」核对请求。结果通过验证后，可从任务详情预览和下载。',
      ),
      el('h3', '', '排查与对比'),
      el('p', '', '切换至开发模式可查看每一步的记录。选择图上的成绩点可定位到评测步骤。'),
      el('h3', '', '当前权限'),
      el(
        'p',
        '',
        allowed.length ? `本机会话已获授权进行${allowed.join('、')}操作。` : '本次会话仅允许查看。',
      ),
      el(
        'p',
        'muted',
        data.access === 'busy'
          ? '其他客户端正在使用工作区。对方退出后将自动恢复操作。'
          : '切换视图不会改变授权。需要更多权限时，请通过本机终端重新打开。',
      ),
    ),
  );
}
