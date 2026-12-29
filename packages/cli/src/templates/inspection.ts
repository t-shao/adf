import type { ExecStepNode } from '@adf/kernel';
import type { WorkerBinding, WorkflowBindings } from '../analysis/workflow-bindings.js';
import type { Descriptor } from '../workflow-definition.js';
import type { Config } from './validation.js';

// Only return display fields. In particular, neither a command's arguments nor
// an agent's prompt, paths, environment or permission object are public ports.
function worker(runner: string, config: Readonly<Config>): WorkerBinding {
  const model = config.model;
  const agent = runner !== 'shell-exec' && runner !== 'shell-evaluator';
  return {
    runner,
    ...(agent && { inline: config.inline === true }),
    ...(agent &&
      typeof model === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(model) && { model }),
  };
}

function admitted(node: ExecStepNode): WorkerBinding {
  return {
    ...worker(node.runner.id, node.config),
    version: node.runner.version,
    inputs: Object.entries(node.inputs).map(([name, port]) => ({
      name,
      kind: port.kind,
      ...(!port.required && { optional: true }),
    })),
    outputs: Object.entries(node.outputs).map(([name, port]) => ({ name, kind: port.kind })),
  };
}

// These are display labels. Do not expose an arbitrary string as a metric or scene.
export function displayLabel(name: string, fallback: string) {
  return /^[\p{L}\p{N}][\p{L}\p{N} _.+-]{0,63}$/u.test(name) ? name : fallback;
}

export function runBindings(
  workflow: Pick<Descriptor, 'maxIterations' | 'steps'>,
): WorkflowBindings {
  const { steps, maxIterations: limit } = workflow;
  const workers: Record<string, WorkerBinding> = {};
  for (const [key, node] of Object.entries(steps.nodes)) if (node) workers[key] = admitted(node);
  return {
    source: 'run',
    limit,
    workers,
    ...(steps.objective && { objective: steps.objective }),
  };
}
