import type { RegisteredWorkflow } from '../../packages/cli/src/workflows/registration.js';
import type { TemplateAssets } from '../../packages/cli/src/templates/assets.js';
import type { ExecStepNode } from '../../packages/kernel/src/index.js';

export const bugTriageWorkflow: RegisteredWorkflow;
export function bugTriageExecutionNodes(config: object, assets: TemplateAssets): {
  reproduce: ExecStepNode;
  diagnose: ExecStepNode;
  fix: ExecStepNode;
  verify: ExecStepNode;

};
