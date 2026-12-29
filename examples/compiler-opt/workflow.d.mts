import type { RegisteredWorkflow } from '../../packages/cli/src/workflows/registration.js';
import type { TemplateAssets } from '../../packages/cli/src/templates/assets.js';
import type { ExecStepNode } from '../../packages/kernel/src/index.js';

export const compilerOptWorkflow: RegisteredWorkflow;
export function compilerOptExecution(config: object, assets: TemplateAssets): {
  prepareBaseline: ExecStepNode;
  generate: ExecStepNode;
  evaluate: ExecStepNode;
  consumeWinner: ExecStepNode;
  evalSpec: { digest: string; manifest: { verifierDigest: string } };
  threshold: number | undefined;
};
