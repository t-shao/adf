import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import type { RegisteredSteps } from '../workflows/registration.js';
import { WorkflowRegistry } from '../workflows/registry.js';
import { object, positiveInteger, validateJson } from './validation.js';
import { parseTemplateYaml } from './yaml.js';

/** Validate the workflow boundary before opening any owner-managed assets or releases. */
export function parseWorkflowTemplate(text: string, workflows?: WorkflowRegistry) {
  const config = parseTemplateYaml(text);
  validateJson(config);
  const raw = object(config, 'config');
  const template = (workflows ?? new WorkflowRegistry()).template(raw.template, raw.revision);
  object(config, 'config', ['template', 'budget', 'input', 'parameters', 'runMode', 'revision']);
  if (raw.runMode !== undefined && raw.runMode !== 'debug')
    throw new Error('Workflow host requires debug mode');
  const maxIterations = positiveInteger(
    object(raw.budget, 'budget', ['maxIterations']).maxIterations,
    'maxIterations',
  );
  if (maxIterations > 64) throw new Error('Workflow budget cannot exceed 64 iterations');
  return { raw, maxIterations, template } as const;
}

export function templateBindings(steps: RegisteredSteps) {
  const { id, revision, parameters, nodes, objective, evaluation } = steps;
  const roles = evaluation?.roles ?? Object.keys(nodes).sort();
  const evaluators = roles.map(role => {
    const node = nodes[role]!;
    const path =
      steps.verifiers && Object.hasOwn(steps.verifiers, role)
        ? steps.verifiers[role]
        : node.config.executable;
    const fingerprint = typeof path === 'string' ? steps.executables?.[path] : undefined;
    return [role, node, fingerprint ?? null];
  });
  const conditions = [
    id,
    revision,
    evaluation?.conditions ?? parameters,
    ...(evaluation?.candidateInputs ? [evaluation.candidateInputs] : []),
    evaluators,
    objective ?? null,
  ];
  return {
    roles: nodes,
    workers: Object.values(nodes),
    memory: nodes,
    tools: Object.values(steps.verifiers ?? {}),
    evaluator: digest(conditions),
    conditions,
    objective,
    bind: (extend: (role: string) => ExecStepNode) => ({
      ...steps,
      nodes: Object.fromEntries(Object.keys(nodes).map(role => [role, extend(role)])),
    }),
  };
}

/** Pin registered evidence and releases to the owner's evaluator, never the mutable Prompt. */
export function registeredScope(steps: RegisteredSteps) {
  const contractDigest = steps.evaluation
    ? templateBindings(steps).evaluator
    : digest([steps.id, steps.revision]);
  return { contractDigest };
}
