/** Display labels for historical step records. Safe to load in the browser. */

export function workflowInfo(id?: string) {
  return { name: id || '任务详情', icon: 'file' as const };
}

export function roleName(role: string, _workflow?: string) {
  return role;
}

export function inputName(port: string, _workflow?: string) {
  if (port === 'adfMemory') return '经验目录';
  if (port === 'adfGuidance') return '本次建议';
  return port;
}

export function materialName(port: string, _workflow?: string) {
  return port;
}

export interface NodeInfo {
  label: string;
  purpose: string;
  approval?: boolean;
  input: string;
  output: string;
}

export function nodeInfo(_workflow: string, id: string): NodeInfo {
  if (id === '__start__')
    return {
      label: '开始',
      purpose: '接收本次运行的初始状态。',
      input: '流程输入',
      output: '初始状态',
    };
  if (id === '__end__')
    return {
      label: '结束',
      purpose: '流程不再调度后续步骤。运行结果以实际记录为准。',
      input: '终止状态',
      output: '运行结果',
    };
  return { label: id, purpose: '由工作流定义的节点。', input: '流程状态', output: '状态更新' };
}
