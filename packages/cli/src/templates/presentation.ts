/** Pure display metadata for the bundled templates. Safe to load in the browser. */

import type { Stage } from '../analysis/run.js';
import type { WorkflowBindings, WorkflowPort } from '../analysis/workflow-bindings.js';
import type { WorkflowEdge } from '../analysis/workflow-map.js';

interface Presentation {
  name: string;
  icon: 'opt' | 'fix' | 'file';
  stages: Stage[];
  diagnosis?: boolean;
}

const templates: Readonly<Record<string, Presentation>> = {
  'compiler-opt': {
    name: '程序优化',
    icon: 'opt',
    stages: ['prepare', 'generate', 'evaluate', 'select', 'consume'],
  },
  'bug-triage': {
    name: '问题修复',
    icon: 'fix',
    stages: ['reproduce', 'diagnose', 'review', 'fix', 'verify'],
    diagnosis: true,
  },
};

function known(id?: string): id is string {
  return !!id && Object.hasOwn(templates, id);
}

export function workflowInfo(id?: string): Presentation {
  return known(id) ? templates[id]! : { name: id || '任务详情', icon: 'file', stages: [] };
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

export const explanations = {
  reproduce: '按照预设重现问题，记录可复查的输入。',
  diagnose: '分析复现结果，生成诊断建议。',
  review: '由使用者确认诊断，再决定是否继续修复。',
  fix: '根据诊断和已有修复记录生成候选文件。',
  verify: '使用预设的验证规则检查本轮文件。',
  prepare: '固定本次运行的输入，作为后续各轮的起点。',
  generate: '根据原始输入和已有最佳方案生成候选文件。',
  evaluate: '先核对候选结果是否正确，只有通过验证的成绩才能参与选择。',
  select: '按目标方向选取最佳有效方案。成绩相同时保留较早的方案。',
  consume: '核对交付文件与最佳方案的内容一致。',
};

export function roleName(role: string, workflow: string | undefined) {
  return workflowInfo(workflow).stages.includes(role as Stage) ? steps[role as Stage] : role;
}

export function generates(stage?: Stage) {
  return stage === 'fix' || stage === 'generate';
}

const inputNames: Record<string, string> = {
  baseline: '基线文件',
  source: '原始输入',
  reproduction: '复现记录',
  diagnosis: '诊断',
  previous: '上轮修复',
  incumbent: '当前最佳方案',
  adfGuidance: '本次建议',
  adfMemory: '经验目录',
};

export function inputName(port: string, workflow: string | undefined) {
  if (port === 'adfMemory' || port === 'adfGuidance') return inputNames[port]!;
  return known(workflow) && Object.hasOwn(inputNames, port) ? inputNames[port]! : port;
}

const materialNames: Record<string, string> = {
  candidate: '候选方案',
  strategy: '方案说明',
  report: '评测原文',
  reproduction: '复现记录',
  diagnosis: '诊断原文',
  regression: '回归测试记录',
};

export function materialName(port: string, workflow: string | undefined) {
  return known(workflow) && Object.hasOwn(materialNames, port) ? materialNames[port]! : port;
}

/** Legacy display only. Never derive a verdict for a different workflow from its prose. */
export function legacyFeedback(workflow: string | undefined, summary: string) {
  if (workflow === 'bug-triage') {
    const repair = /^Repair [0-9a-f]{12} verification result was (pass|reject)\.$/.exec(summary);
    if (repair) return { label: repair[1] === 'pass' ? '修复通过验证' : '修复未通过验证' };
  }
  if (workflow !== 'compiler-opt') return;
  const fact =
    /^(?:Candidate [0-9a-f]{12} )?(passed|rejected|[a-z_]+_failed)\.(?: ([\w.-]{1,64})=([+\-\d.eE]+) \((?:maximize|minimize)\)\.)?(?: ([a-z][a-z0-9-]*(?:, [a-z][a-z0-9-]*)*))?$/.exec(
      summary,
    );
  if (!fact || (!summary.startsWith('Candidate ') && !fact[2])) return;
  const [, verdict, key, value, tags] = fact;
  return { label: verdict === 'passed' ? '验证通过' : '未通过验证', key, value, tags };
}

export interface NodeInfo {
  label: string;
  purpose: string;
  approval?: boolean;
  input: string;
  output: string;
}

const ports: Record<Stage, [string, string]> = {
  reproduce: ['问题输入', '复现记录'],
  diagnose: ['复现记录', '诊断建议'],
  review: ['诊断建议', '确认或拒绝'],
  fix: ['诊断、复现记录、上一轮候选', '修复候选'],
  verify: ['修复候选、诊断', '验证结论'],
  prepare: ['原始输入或历史起点', '基线、初始最佳'],
  generate: ['基线、当前最佳', '候选文件'],
  evaluate: ['候选文件、评测规则', '硬性检查结果、指标'],
  select: ['评测结果、当前最佳', '最佳候选、停止条件'],
  consume: ['最佳候选', '已核对的交付文件'],
};

// Labels are presentation hints only. Nodes, branches and reachability come
// exclusively from the compiled LangGraph definition.
export function nodeInfo(
  workflow: string,
  id: string,
  outputs?: readonly WorkflowPort[],
): NodeInfo {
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
  if (workflowInfo(workflow).stages.includes(id as Stage)) {
    const stage = id as Stage;
    const [input, defaultOutput] = ports[stage];
    const output =
      stage === 'verify' && outputs
        ? outputs.some(port => port.name === 'regression')
          ? '验证结论、回归记录'
          : '验证结论（pass / reject）'
        : defaultOutput;
    return {
      label: steps[stage],
      purpose: explanations[stage],
      input,
      output,
      ...(stage === 'review' && { approval: true }),
    };
  }
  return { label: id, purpose: '由工作流定义的节点。', input: '流程状态', output: '状态更新' };
}

// Text for LangGraph's named branch outcomes. The graph alone associates
// each outcome with its source and destination.
export const branchLabels: Record<string, readonly [short: string, condition: string]> = {
  diagnosis_declined: ['拒绝授权', '诊断执行请求被拒绝'],
  diagnosis_ready: ['诊断就绪', '诊断已生成，等待人工确认'],
  review_stopped: ['拒绝或中止', '使用者拒绝诊断或中止任务'],
  approved: ['确认', '诊断获批，开始修复'],
  fix_declined: ['拒绝授权', '修复执行请求被拒绝'],
  candidate_ready: ['生成成功', '候选生成成功，进入验证或评测'],
  repair_finished: ['完成或停止', '验证通过、中止，或失败且修复轮次用完'],
  retry_fix: ['重试', '验证未通过且还有修复轮次'],
  generation_declined: ['拒绝授权', '生成请求被拒绝'],
  no_winner: ['无有效候选', '预算耗尽或达到停止条件，仍无有效候选'],
  next_round: ['继续迭代', '本轮未达到停止阈值且仍有预算'],
  deliver_winner: ['交付', '达到目标，或预算耗尽且有有效候选'],
};

export function templateRoute(
  workflow: string,
  { source, conditional, route }: WorkflowEdge,
): readonly [string, string] | undefined {
  if (!workflowInfo(workflow).stages.includes(source as Stage)) return;
  if (conditional)
    return route && Object.hasOwn(branchLabels, route) ? branchLabels[route] : undefined;
  if (source === 'evaluate') return ['完成评测', '包括硬性检查未通过的轮次，由选优节点判断资格'];
}

export interface Contract {
  runner?: string;
  inputs: WorkflowPort[];
  outputs: WorkflowPort[];
}

const file = (name: string, optional = false): WorkflowPort => ({ name, kind: 'file', optional });

// Unbound template ports by worker role. An admitted worker's actual contract
// always wins. The graph itself declares which nodes use the same worker.
function command(inputs: WorkflowPort[], output?: string): Contract {
  return { runner: 'shell-exec', inputs, outputs: output ? [file(output)] : [] };
}
function generator(inputs: WorkflowPort[], output: string): Contract {
  return { inputs, outputs: [file(output)] };
}

const contracts: Record<string, Record<string, Contract>> = {
  'bug-triage': {
    reproduce: command([file('source')], 'reproduction'),
    diagnose: generator([file('reproduction')], 'diagnosis'),
    fix: generator([file('diagnosis'), file('reproduction'), file('previous', true)], 'candidate'),
    verify: command([file('candidate')]),
  },
  'compiler-opt': {
    prepare: command([file('source')], 'baseline'),
    generate: generator([file('baseline'), file('incumbent', true)], 'candidate'),
    evaluate: {
      runner: 'shell-evaluator',
      inputs: [file('candidate')],
      outputs: [{ name: 'report', kind: 'eval-report' }],
    },
    consume: command([file('best')], 'consumed'),
  },
};

export function workerContract(workflow: string, role?: string) {
  const entry = Object.hasOwn(contracts, workflow) ? contracts[workflow] : undefined;
  return entry && role && Object.hasOwn(entry, role) ? entry[role] : undefined;
}

export function nodeBudget(workflow: string, id: string, bindings?: WorkflowBindings) {
  const rounds = bindings?.limit;
  if (workflow === 'compiler-opt' && id === 'select') {
    const objective = bindings?.objective;
    if (!objective) return;
    const lower = objective.direction === 'minimize';
    return [
      objective.metric,
      lower ? '越小越好' : '越大越好',
      objective.target !== undefined && `目标 ${lower ? '≤' : '≥'} ${objective.target}`,
      rounds && `最多 ${rounds} 轮`,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (workflow === 'bug-triage' && id === 'verify' && rounds) return `最多修复 ${rounds} 轮`;
}
