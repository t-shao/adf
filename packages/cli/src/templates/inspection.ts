import type { ExecStepNode } from '@adf/kernel';
import { commandRunner, evaluationRunner, generatorIds } from '@adf/runtime/host';
import type { WorkerBinding, WorkflowBindings } from '../analysis/workflow-bindings.js';
import type { Descriptor } from '../workflow-definition.js';
import { type Config, choice, object } from './validation.js';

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

function declared(raw: unknown): WorkerBinding {
  const config = object(raw, 'generator');
  const runner = choice(config.runner, 'runner', generatorIds);
  return {
    ...worker(runner, config),
    strategy: config.strategy === true,
    memory: config.memory !== undefined,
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

export function presetBindings(
  kind: Descriptor['steps']['kind'],
  raw: Config,
  limit: number,
): WorkflowBindings {
  const command = { runner: commandRunner.id };
  if (kind === 'bug-triage')
    return {
      source: 'preset',
      limit,
      workers: {
        reproduce: command,
        diagnose: declared(raw.diagnose),
        fix: declared(raw.fix),
        verify: { ...command, regression: object(raw.verify, 'verify').regression === true },
      },
    };
  if (kind !== 'compiler-opt') throw new Error('Unsupported workflow');
  const spec = object(raw.evalSpec, 'evalSpec');
  const { metric, direction } = spec;
  const target = raw.routerThreshold;
  return {
    source: 'preset',
    limit,
    workers: {
      prepare: command,
      generate: declared(raw.generator),
      evaluate: { runner: evaluationRunner.id },
      consume: command,
    },
    ...(typeof metric === 'string' &&
      (direction === 'minimize' || direction === 'maximize') && {
        objective: {
          metric: displayLabel(metric, '目标指标'),
          direction,
          ...(typeof target === 'number' && { target }),
        },
      }),
  };
}

export function runBindings(
  workflow: Pick<Descriptor, 'maxIterations' | 'steps'>,
): WorkflowBindings {
  const { steps, maxIterations: limit } = workflow;
  const workers: Record<string, WorkerBinding> = {};
  if (steps.kind === 'compiler-opt') {
    const { metric, direction } = steps.evalSpec.manifest;
    const target = steps.threshold;
    workers.prepare = admitted(steps.prepareBaseline);
    workers.generate = admitted(steps.generate);
    workers.evaluate = admitted(steps.evaluate);
    workers.consume = admitted(steps.consumeWinner);
    return {
      source: 'run',
      limit,
      workers,
      objective: {
        metric: displayLabel(metric, '目标指标'),
        direction,
        ...(target !== undefined && { target }),
      },
    };
  }

  for (const [key, node] of Object.entries(steps.nodes)) if (node) workers[key] = admitted(node);
  return {
    source: 'run',
    limit,
    workers,
    ...(steps.kind === 'registered' && steps.objective && { objective: steps.objective }),
  };
}
