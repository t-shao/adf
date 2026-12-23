import { roleName as recipient } from '../../templates/presentation.js';
import type { Guidance } from '../contracts.js';
import { RequestError } from './client.js';
import { dismiss, show } from './dialogs.js';
import { button, el, fold } from './elements.js';
import { time } from './language.js';
import { select } from './view-editor.js';

export type SendSuggestion = (role: string, text: string, key: string) => Promise<void>;

export function suggest(inbox: Guidance, workflow: string | undefined, send: SendSuggestion) {
  const roles = inbox.roles.map(
    (role, index) => [role, recipient(role, workflow) + (index ? '' : '（默认）')] as const,
  );
  const role = select('接收角色', roles, inbox.roles[0]!);
  const input = el('textarea');
  input.rows = 5;
  input.placeholder = '补充约束、实现思路或希望尝试的方向';
  input.setAttribute('aria-label', '建议内容');
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  const cancel = button('取消', dismiss, 'plain');
  const commit = button('发送建议', () => void submit(), 'button primary');
  const body = el(
    'div',
    'suggestion-form',
    el('p', 'muted', '仅用于下一次尚未准备输入的调用。已在执行或等待审批的调用不会改变。'),
    roles.length > 1
      ? el('label', '', '接收角色', role)
      : el('p', '', '接收角色　', recipient(role.value, workflow)),
    el('label', '', '建议内容', input),
    error,
    el('div', 'view-actions', cancel, commit),
  );
  const dialog = show('向助手提供建议', body);
  let key = crypto.randomUUID();
  const edited = () => {
    key = crypto.randomUUID();
    commit.disabled = !input.value.trim();
    error.textContent = '';
  };
  input.oninput = edited;
  role.onchange = edited;
  edited();
  input.focus();
  async function submit() {
    const text = input.value.trim();
    if (!text || commit.disabled) return;
    if (new TextEncoder().encode(text).length > 2048) {
      error.textContent = '建议过长，请精简到 2048 字节以内。';
      return;
    }
    input.disabled = true;
    role.disabled = true;
    commit.disabled = true;
    try {
      await send(role.value, text, key);
      if (dialog.isConnected) dismiss();
    } catch (cause) {
      error.textContent =
        cause instanceof RequestError && cause.status === 409
          ? '运行已结束或请求已变化，请关闭并刷新。'
          : cause instanceof RequestError && cause.status === 400
            ? '本次无法接收更多建议，请核对内容及待送达数量。'
            : '暂时无法确认是否送达。可保留原文重试，重复请求只记录一次。';
      input.disabled = false;
      role.disabled = false;
      commit.disabled = false;
    }
  }
}

const names = {
  pending: '待送达',
  reserved: '已排入',
  entered: '已送达',
  undelivered: '未送达',
  uncertain: '待核实',
};

export function suggestionHistory(inbox: Guidance, workflow: string | undefined) {
  const rows = inbox.messages.map(item =>
    el(
      'li',
      '',
      el(
        'div',
        'inline',
        el('strong', '', recipient(item.role, workflow)),
        item.call ? `第 ${item.call} 次调用 · ` : undefined,
        names[item.state],
        el('small', 'muted', time(item.created, 'full')),
      ),
      item.text && el('p', 'suggestion-text', item.text),
    ),
  );
  const block = fold(
    `人工建议 · ${rows.length}`,
    'suggestions',
    el('p', 'muted', '“已送达”表示这次调用包含了建议。是否采用可对比每轮方案和评测结果。'),
    el('ol', 'suggestion-history', ...rows),
  );
  block.classList.add('guidance');
  return block;
}
