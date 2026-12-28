import { readFileSync } from 'node:fs';
import { loadHostPolicy } from '@adf/runtime/host';
import { bugTriageWorkflow } from '../../../examples/bug-triage/workflow.mjs';
import { compilerOptWorkflow } from '../../../examples/compiler-opt/workflow.mjs';
import { registeredScope } from '../src/templates/registry.js';
import { readWorkflow } from '../src/workflow-definition.js';
import { WorkflowRegistry } from '../src/workflows/registry.js';

export const samples = [bugTriageWorkflow, compilerOptWorkflow];
export const workflows = new WorkflowRegistry(samples);

// Keep the sample's worker parameters available to the policy and holdout fixtures.
export function sampleConfig({
  template,
  budget,
  input,
  ...parameters
}: {
  template: string;
  budget: { maxIterations: number };
  input?: unknown;
  [key: string]: unknown;
}) {
  return { template, revision: 'v1', budget, input, parameters };
}

export function sampleScope(
  config: string,
  options: { runners: Parameters<typeof readWorkflow>[2]; policyPath: string },
) {
  const { original } = readWorkflow(config, readFileSync(config, 'utf8'), options.runners, {
    workflows,
    selection: 'scope',
    owner: loadHostPolicy(options.policyPath).memory,
  });
  return registeredScope(original.steps);
}

export function sampleSplit(development: string, held: string) {
  return {
    development: [{ family: 'development', taskDigest: development, sourceDigest: development }],
    selection: [],
    final: [{ family: 'held', taskDigest: held, sourceDigest: held }],
  };
}
