/** Pure display metadata for the bundled templates. Safe to load in the browser. */
import type { Stage } from '../analysis/run.js';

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
