import type { Dashboard, Exploration, RoundEvidence, RunDetail, RunSummary } from '../contracts.js';
import { RequestError } from './client.js';
import { dismiss, show } from './dialogs.js';
import { button, el, fold, link } from './elements.js';
import { recipient } from './guidance.js';
import { measure, time } from './language.js';
import { select } from './view-editor.js';

export function originLabel(origin: NonNullable<RunSummary['origin']>) {
  return `第 ${origin.round} 轮 · ${origin.mode === 'state' ? '延续状态' : '从方案开始'}`;
}

export function relatives(run: RunDetail, data: Dashboard) {
  const parent = run.origin;
  const children = data.runs.filter(item => item.origin?.parent === run.id);
  if (!parent && !children.length) return;
  const block = el('div', 'lineage');
  if (parent) {
    const label = originLabel(parent);
    block.append(
      el(
        'div',
        'inline',
        el('span', 'muted', '探索起点'),
        label,
        data.runs.some(item => item.id === parent.parent) &&
          link(`run/${parent.parent}`, 'text-link', '查看原运行'),
      ),
    );
    if (parent.mode === 'state')
      block.append(el('small', 'muted', `已继承 ${parent.offset} 轮历史，以下只统计新增轮次。`));
  }
  if (children.length) {
    const items = children.map(item =>
      link(
        `run/${item.id}`,
        'inline branch-link',
        el('span', 'text-link', originLabel(item.origin!)),
        item.score !== undefined && measure(item),
        item.registered && el('small', 'muted', time(item.registered, 'full')),
      ),
    );
    block.append(fold(`后续探索 · ${children.length}`, 'children', ...items));
  }
  return block;
}

type Launch = (draft: Exploration) => Promise<{ id: string } | { queued: true }>;

export function explore(
  run: RunDetail,
  starting: RoundEvidence,
  advice: boolean,
  launch: Launch,
  onQueued: () => void,
) {
  if (!run.explore) return;
  const { modes, maxRounds } = run.explore;
  const mode = select(
    '探索方式',
    modes.map(item => [item, item === 'state' ? '延续当时的状态' : '从当轮方案重新开始'] as const),
    modes[0]!,
  );
  const budget = el('input');
  budget.type = 'number';
  budget.min = '1';
  budget.step = '1';
  budget.max = String(maxRounds);
  budget.value = String(run.limit ?? 1);
  budget.setAttribute('aria-label', '新增轮数');
  const roles = advice && run.guidance?.roles;
  const role = roles
    ? select(
        '接收角色',
        roles.map(id => [id, recipient(id)] as const),
        roles[0]!,
      )
    : undefined;
  const text = el('textarea');
  text.rows = 3;
  text.placeholder = '只在新分支的第一次匹配调用中使用';
  text.setAttribute('aria-label', '补充思路');
  const info = el('p', 'muted');
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  const confirm = button('开始探索', () => void submit(), 'button primary');
  const dialog = show(
    `从第 ${starting.round} 轮探索`,
    el(
      'div',
      'suggestion-form exploration-form',
      starting.verdict !== 'passed' &&
        el('p', 'warning', '这一轮没有合格结果。新方案仍须独立验证。'),
      el('label', '', '探索方式', mode),
      info,
      el(
        'label',
        '',
        '新增轮数',
        budget,
        el('small', 'muted', `独立预算，最多 ${maxRounds} 轮。原运行保持不变。`),
      ),
      role && el('label', '', '补充思路（可选）', text),
      role && roles && roles.length > 1 && el('label', '', '接收角色', role),
      error,
      el('div', 'view-actions', button('取消', dismiss, 'plain'), confirm),
    ),
  );
  let key = crypto.randomUUID();
  const edit = () => {
    key = crypto.randomUUID();
    info.textContent =
      mode.value === 'state'
        ? '沿用当时的基线、历史最佳、版本和经验，继续尝试新方案。'
        : '用当轮方案作为新输入，按当前配置重新准备和验证。';
    error.textContent = '';
  };
  for (const input of [mode, budget, text, role]) if (input) input.oninput = edit;
  edit();
  async function submit() {
    if (confirm.disabled) return;
    const rounds = budget.valueAsNumber;
    if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > maxRounds) {
      error.textContent = `请输入 1 到 ${maxRounds} 之间的整数。`;
      return;
    }
    const suggestion = text.value.trim();
    if (new TextEncoder().encode(suggestion).length > 2048) {
      error.textContent = '建议过长，请精简到 2048 字节以内。';
      return;
    }
    const draft: Exploration = {
      key,
      round: starting.round,
      mode: mode.value === 'state' ? 'state' : 'artifact',
      budget: { rounds },
      ...(role && suggestion ? { guidance: { role: role.value, text: suggestion } } : {}),
    };
    const lock = (busy: boolean) => {
      for (const field of [confirm, mode, budget, text, role]) if (field) field.disabled = busy;
      confirm.textContent = busy ? '正在提交…' : '开始探索';
    };
    lock(true);
    try {
      const result = await launch(draft);
      if (!dialog.isConnected) return;
      dismiss();
      if ('id' in result) location.hash = `/run/${result.id}`;
      else onQueued();
    } catch (cause) {
      lock(false);
      error.textContent =
        cause instanceof RequestError && cause.reason === 'stale'
          ? '该起点的版本或证据已变化。请刷新，或选择从方案重新开始。'
          : cause instanceof RequestError && cause.status === 400
            ? '当前配置不支持这次探索，请核对预算和接收角色。'
            : '提交结果还未确认。请查看后续探索，或保留当前内容重试。';
    }
  }
}
