import type { Dashboard, Preset, RunDetail } from '../contracts.js';
import { button, el, fact, fold, iconButton } from './elements.js';
import { fileContents } from './files.js';
import { goal, inheritedWinner, measure, metricName, phaseName, workflowInfo } from './language.js';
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

/** Keep the draft in this dialog until the host acknowledges it or the user closes it. */
export function confirmText(
  title: string,
  panel: HTMLElement,
  input: HTMLTextAreaElement,
  action: { label: string; destructive: boolean; maxBytes?: number },
  save: (text: string) => Promise<string | undefined>,
) {
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  panel.append(error);
  input.oninput = () => {
    error.textContent = '';
  };
  const submit = button(
    action.label,
    send,
    action.destructive ? 'button danger' : 'button primary',
  );
  const cancel = button('取消', dismiss);
  const dialog = show(title, panel, el('div', 'dialog-actions', cancel, submit));
  input.focus();

  async function send() {
    const text = input.value.trim();
    if (!text) error.textContent = '请先填写内容。';
    else if (action.maxBytes && new TextEncoder().encode(text).length > action.maxBytes)
      error.textContent = `内容超过 ${action.maxBytes} 字节，请缩短后重试。`;
    else if (text.includes('\0')) error.textContent = '内容包含无效字符，请检查后重试。';
    else {
      error.textContent = '';
      submit.disabled = true;
      submit.textContent = '正在提交…';
      cancel.textContent = '关闭';
      input.readOnly = true;
      const problem = await save(text);
      if (!dialog.isConnected) return;
      if (!problem) return dismiss();
      input.readOnly = false;
      submit.disabled = false;
      submit.textContent = action.label;
      cancel.textContent = '取消';
      error.textContent = problem;
    }
    input.focus();
  }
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
  const workflow = workflowInfo(preset.workflow);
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
    fact('任务类型', workflow.name),
    fact('输入', preset.input === 'file' ? '本机登记的文件' : '预设中的固定内容'),
    fact('尝试上限', `${preset.limit} 轮`),
    preset.memory && fact('经验', '启动时选取，运行中保持不变'),
    preset.pinned && fact('指令版本', '使用预设指定的已发布版本'),
    preset.agent && fact('助手执行', '预授权范围内可直接执行，其他调用需逐次确认'),
    workflow.diagnosis && fact('诊断确认', '修复前需确认诊断'),
    !workflow.stages.length && fact('所需确认', '工作流提出请求时需在运行详情中确认'),
    Boolean(workflow.stages.length) &&
      !preset.agent &&
      !workflow.diagnosis &&
      fact('所需确认', '无需额外确认'),
    el(
      'p',
      'muted',
      retry
        ? '从当前预设的输入重新开始，不继承原方案或进度。原运行会保留，并与新运行关联。'
        : '启动后，已获授权的步骤会直接执行。',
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
    reject: [
      '拒绝本次请求？',
      workflowInfo(run.workflow).stages.length
        ? '拒绝后将结束本次运行，当前请求不会执行。'
        : '工作流会收到拒绝决定，并按流程定义继续或结束。',
      '确认拒绝',
    ],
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
    report && text && workflowInfo(report.workflow).stages.length
      ? reportPreview(report, text)
      : fileContents(text, size),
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
    grants.feedback && '维护经验',
    grants.validate && '启动验证',
    grants.publish && '管理发布',
  ].filter(Boolean);
  show(
    '使用工作台',
    el(
      'div',
      'help-text',
      el('h3', '', data.single ? '查看本次运行' : '先看成果'),
      el(
        'p',
        '',
        data.single
          ? '这里只显示一次运行。通过本机工作区入口可以浏览其他任务。'
          : '「成果」优先显示需处理的任务。点开一行查看每轮成绩，在「自主表现」里比较不同组的首次运行。',
      ),
      !data.single && el('h3', '', '跟进运行'),
      !data.single &&
        el(
          'p',
          '',
          data.presets.length && grants.run
            ? '可从「任务预设」选择并启动任务。'
            : '本机工作流启动后会出现在「运行」。',
          '切到「关系图」追溯分支和重跑。打开运行，点「关联运行」可与来源对比。',
        ),
      !data.single && grants.memory && el('h3', '', '持续改进'),
      !data.single &&
        grants.memory &&
        el(
          'p',
          '',
          '到「经验与改进」查看策略建议，展开历史方案核对实测结果。任务里的「经验使用」会列出助手可查和实际打开过的内容。',
          grants.rsi && '新版本需要通过对照验证，再由人确认发布。',
        ),
      el('h3', '', '检查细节'),
      el('p', '', '打开右上角的工作台选项，切换到开发视图可查看执行记录。'),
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
