import type { WorkerBinding, WorkflowBindings } from '../../analysis/workflow-bindings.js';
import type { WorkflowDefinition, WorkflowEdge, WorkflowMap } from '../../analysis/workflow-map.js';
import {
  branchLabels,
  type Contract,
  nodeInfo,
  workerContract,
  workflowInfo,
} from '../../templates/presentation.js';

export interface MapContext {
  workflow: string;
  definition: WorkflowDefinition;
  trace?: WorkflowMap;
  bindings?: WorkflowBindings;
}

interface Engine {
  kind:
    | 'command'
    | 'agent'
    | 'human'
    | 'frame'
    | 'parallel'
    | 'choice'
    | 'off'
    | 'unknown'
    | 'interrupt';
  label: string;
  detail: string;
}

function engineFor(
  context: MapContext,
  id: string,
  contract?: Contract,
  worker?: WorkerBinding,
): Engine {
  const step = context.definition.annotations?.[id];
  if (step?.kind === 'disabled')
    return { kind: 'off', label: '未启用', detail: '此版本未启用该节点。' };
  if (step?.kind === 'parallel')
    return {
      kind: 'parallel',
      label: '并行任务',
      detail: 'LangGraph 可在同一步向此节点分发多个任务。',
    };
  if (step?.kind === 'interrupt') {
    if (context.workflow === 'bug-triage' && id === 'review')
      return {
        kind: 'human',
        label: '人工审批',
        detail: 'LangGraph interrupt · 等待使用者确认、拒绝或中止。',
      };
    return {
      kind: 'interrupt',
      label: '中断点',
      detail: 'LangGraph interrupt · 等待外部输入后恢复。',
    };
  }
  if (step?.kind === 'state' || id === '__start__' || id === '__end__')
    return { kind: 'frame', label: '框架逻辑', detail: '由 LangGraph 处理流程状态。' };

  const runner = worker?.runner ?? contract?.runner;
  if (!runner) {
    if (contract)
      return {
        kind: 'choice',
        label: 'Agent / 命令',
        detail: `角色 ${step?.role} · 由任务预设指定 Agent 或受信命令。`,
      };
    return {
      kind: 'unknown',
      label: '未声明',
      detail: step?.role ? `角色 ${step.role} · 未提供执行器信息。` : '此节点未提供执行器信息。',
    };
  }
  const identity = worker?.version ? `${runner} v${worker.version}` : runner;
  const role = `角色 ${step?.role}`;
  const detail = [identity, role].join(' · ');
  if (runner === 'shell-evaluator')
    return {
      kind: 'command',
      label: '评测器',
      detail: `${detail} · 按固定评测规范检查正确性和指标`,
    };
  if (runner === 'shell-exec') return { kind: 'command', label: '受信命令', detail };
  if (runner !== 'codex' && runner !== 'agy') return { kind: 'unknown', label: runner, detail };
  return {
    kind: 'agent',
    label: runner === 'codex' ? 'Codex' : 'AGY',
    detail: [identity, worker?.model, role, worker?.inline && '内联输出']
      .filter(Boolean)
      .join(' · '),
  };
}

export function describeNode(context: MapContext, id: string) {
  const { workflow, bindings, definition } = context;
  const info = { ...nodeInfo(workflow, id) };
  const step =
    definition.annotations && Object.hasOwn(definition.annotations, id)
      ? definition.annotations[id]
      : undefined;
  const role = step?.kind === 'worker' ? step.role : undefined;
  const contract = workerContract(workflow, role);
  const worker =
    role && bindings && Object.hasOwn(bindings.workers, role) ? bindings.workers[role] : undefined;
  const engine = engineFor(context, id, contract, worker);
  const inputs = worker?.inputs ?? [...(contract?.inputs ?? [])];
  const outputs = worker?.outputs ?? [...(contract?.outputs ?? [])];
  if (!worker?.inputs && worker?.memory) inputs.push({ name: 'adfMemory', kind: 'json' });
  if (!worker?.outputs) {
    if (worker?.strategy) outputs.push({ name: 'strategy', kind: 'text' });
    if (worker?.regression) outputs.push({ name: 'regression', kind: 'file' });
  }
  const branches = definition.edges.filter(
    edge => edge.source === id && edge.conditional && !inactiveRoute(context, edge),
  );
  if (workflow === 'bug-triage' && id === 'verify') {
    info.output = outputs.some(port => port.name === 'regression')
      ? '验证结论、回归记录'
      : '验证结论（pass / reject）';
  }
  if (!workflowInfo(workflow).stages.length && step) {
    info.input = inputs.map(port => port.name).join('、') || step.reads.join('、') || '未声明';
    info.output = outputs.map(port => port.name).join('、') || step.writes.join('、') || '未声明';
  }
  return {
    ...info,
    engine,
    inputs,
    outputs,
    worker,
    step,
    runner: worker?.runner ?? contract?.runner,
    branches: branches.length,
  };
}

export function inactiveRoute({ definition }: Pick<MapContext, 'definition'>, edge: WorkflowEdge) {
  const annotations = definition.annotations;
  return (
    annotations?.[edge.source]?.kind === 'disabled' ||
    annotations?.[edge.target]?.kind === 'disabled'
  );
}

export function routeInfo(
  context: MapContext,
  edge: WorkflowEdge,
): readonly [string, string, 'implicit'?] {
  if (inactiveRoute(context, edge)) return ['未启用', '此分支在当前版本未启用'];
  const known = workflowInfo(context.workflow).stages.some(stage => stage === edge.source);
  if (edge.conditional && known && edge.route && Object.hasOwn(branchLabels, edge.route))
    return branchLabels[edge.route]!;
  if (edge.conditional) return ['按条件', edge.route ?? '由工作流状态决定'];
  if (context.definition.annotations?.[edge.source]?.kind === 'parallel')
    return ['汇合', '本步任务完成后进入下一步', 'implicit'];
  if (context.workflow === 'compiler-opt' && edge.source === 'evaluate')
    return ['完成评测', '包括硬性检查未通过的轮次，由选优节点判断资格'];
  if (edge.target === '__end__') return ['结束', '此节点完成后结束执行', 'implicit'];
  return ['直接', '当前节点完成后进入下一步', 'implicit'];
}

/** Checkpoints list scheduled nodes, not the branch taken by each task.
 * Count a repeated Send destination once. Suppress indistinguishable routes
 * and any conditional hop another concurrent source could have triggered. */
export function observedTargets(
  definition: WorkflowDefinition,
  sources: readonly string[],
  targets: readonly string[],
  id: string,
): string[] {
  if (!sources.includes(id) || !targets.length) return [];
  const active = new Set(sources);
  const next = new Set(targets);
  const candidates = new Map<string, WorkflowEdge>();
  const duplicate = new Set<string>();
  const competing = new Set<string>();
  for (const edge of definition.edges) {
    if (!active.has(edge.source) || !next.has(edge.target) || inactiveRoute({ definition }, edge))
      continue;
    if (edge.source !== id) {
      competing.add(edge.target);
      continue;
    }
    if (candidates.has(edge.target)) duplicate.add(edge.target);
    candidates.set(edge.target, edge);
  }
  const observed: string[] = [];
  for (const [target, edge] of candidates) {
    if (duplicate.has(target) || (edge.conditional && competing.has(target))) continue;
    observed.push(target);
  }
  return observed;
}
