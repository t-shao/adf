import type { ExecStepNode } from '@adf/kernel';
import { commandRunner, generatorIds, generatorOptions, withMemory } from '@adf/runtime/host';
import type { TemplateAssets } from './assets.js';
import { choice, object, positiveInteger, string, strings, validateJson } from './validation.js';
import { parseTemplateYaml } from './yaml.js';

/** Validate the workflow boundary before opening any owner-managed assets or releases. */
export function parseWorkflowTemplate(text: string) {
  const config = parseTemplateYaml(text);
  validateJson(config);
  const raw = object(config, 'config');
  const kind = choice(raw.template, 'template', ['bug-triage', 'compiler-opt'] as const);
  object(config, 'config', [
    'template',
    'budget',
    'input',
    'parameters',
    'runMode',
    ...(kind === 'bug-triage'
      ? ['reproduce', 'diagnose', 'fix', 'verify']
      : ['generator', 'evalSpec', 'routerThreshold']),
  ]);
  if (raw.runMode !== undefined && raw.runMode !== 'debug')
    throw new Error('Workflow host requires debug mode');
  if (Object.keys(object(raw.parameters ?? {}, 'parameters')).length)
    throw new Error('Workflow host does not support extra template parameters yet');
  const maxIterations = positiveInteger(
    object(raw.budget, 'budget', ['maxIterations']).maxIterations,
    'maxIterations',
  );
  if (maxIterations > 64) throw new Error('Workflow budget cannot exceed 64 iterations');
  return { raw, kind, maxIterations };
}

export const file = { kind: 'file' } as const;
export const requiredFile = { ...file, required: true };
export const report = { kind: 'eval-report' } as const;

export function commandNode(
  raw: unknown,
  path: string,
  input: string,
  output?: string,
  extraInputs: ExecStepNode['inputs'] = {},
): ExecStepNode {
  const command = object(raw, path, ['executable', 'args', 'timeoutMs']);
  return {
    kind: 'exec',
    runner: commandRunner,
    inputs: { [input]: requiredFile, ...extraInputs },
    outputs: output ? { [output]: file } : {},
    outcomes: output ? ['ok'] : ['pass', 'reject'],
    config: {
      executable: string(command.executable, `${path}.executable`),
      args: strings(command.args, `${path}.args`),
      ...(command.timeoutMs === undefined
        ? {}
        : { timeoutMs: positiveInteger(command.timeoutMs, `${path}.timeoutMs`) }),
      inputFiles: Object.fromEntries(
        [input, ...Object.keys(extraInputs)].map(port => [port, port]),
      ),
      outputSpecs: output ? { [output]: { kind: 'file', relativePath: output } } : {},
      successOutcome: output ? 'ok' : 'pass',
      ...(output ? {} : { nonZeroExitOutcome: 'reject' }),
    },
  };
}

export function copyNode(input: string, output: string): ExecStepNode {
  return commandNode(
    {
      executable: '/bin/cp',
      args: [`{{input.${input}}}`, `{{output.${output}}}`],
    },
    'copy',
    input,
    output,
  );
}

export function generatorNode(
  raw: unknown,
  nodeId: string,
  input: string,
  output: string,
  assets: TemplateAssets,
  extraInputs: ExecStepNode['inputs'] = {},
): ExecStepNode {
  const config = object(raw, nodeId);
  const runner = choice(config.runner, `${nodeId}.runner`, generatorIds);
  if (runner === commandRunner.id) {
    object(config, nodeId, ['runner', 'command']);
    return commandNode(config.command, `${nodeId}.command`, input, output, extraInputs);
  }
  object(config, nodeId, [
    'runner',
    'prompt',
    'memories',
    'memory',
    'release',
    'permissions',
    'executable',
    'model',
    'timeoutMs',
  ]);
  const prompt = string(config.prompt, `${nodeId}.prompt`);
  const memories = strings(
    config.memories === undefined ? [] : config.memories,
    `${nodeId}.memories`,
  );
  const permissions = choice(
    config.permissions === undefined ? 'workspace-write' : config.permissions,
    `${nodeId}.permissions`,
    ['workspace-write', 'read-only'],
  );
  const { runner: agent, sandbox, outputSpec } = generatorOptions(runner, permissions, output);
  const node: ExecStepNode = {
    kind: 'exec',
    runner: agent,
    activationMode: 'explicit',
    inputs: { [input]: requiredFile, ...extraInputs },
    outputs: { [output]: file },
    outcomes: ['ok'],
    config: {
      promptRef: assets.asset(`${nodeId}-prompt`, 'prompt', prompt),
      memories: memories.map((memory, index) =>
        assets.asset(`${nodeId}-memory-${index + 1}`, 'memory', memory),
      ),
      sandbox,
      ...(config.executable === undefined
        ? {}
        : { executable: string(config.executable, `${nodeId}.executable`) }),
      ...(config.model === undefined ? {} : { model: string(config.model, `${nodeId}.model`) }),
      ...(config.timeoutMs === undefined
        ? {}
        : { timeoutMs: positiveInteger(config.timeoutMs, `${nodeId}.timeoutMs`) }),
      inputFiles: Object.fromEntries(
        [input, ...Object.keys(extraInputs)].map(port => [port, port]),
      ),
      outputSpecs: {
        [output]: {
          kind: 'file',
          ...outputSpec,
        },
      },
      successOutcome: 'ok',
    },
  };
  const base = config.memory === undefined ? node : withMemory(node, config.memory);
  return assets.pin(nodeId, base, config.release);
}
