import type { ExecStepNode } from '@adf/kernel';
import {
  commandRunner,
  generatorIds,
  generatorOptions,
  isAgyProfileId,
  withMemory,
} from '@adf/runtime/host';
import type { TemplateAssets } from './assets.js';
import { choice, object, positiveInteger, string, strings } from './validation.js';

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

function withStrategy(node: ExecStepNode): ExecStepNode {
  const command = node.runner.id === commandRunner.id;
  if (!command && !node.config.inline && node.config.sandbox !== 'workspace-write')
    throw new Error('A strategy summary needs a separate workspace candidate output');
  const strategy = command
    ? { kind: 'text', relativePath: 'strategy.txt' }
    : { kind: 'text', fromLastMessage: true };
  return {
    ...node,
    outputs: { ...node.outputs, strategy: { kind: 'text' } },
    config: {
      ...node.config,
      ...(!command
        ? {
            instructions: node.config.inline
              ? 'In the strategy field, summarize what you actually changed and why. Include uncertainties, not predicted results.'
              : 'In your final message, summarize what you actually changed in the candidate and why. State uncertainties. Do not predict test results.',
          }
        : {}),
      outputSpecs: { ...object(node.config.outputSpecs, 'outputSpecs'), strategy },
    },
  };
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
  if (
    config.strategy !== undefined &&
    (typeof config.strategy !== 'boolean' || output !== 'candidate')
  )
    throw new Error('Only candidate generators support a strategy summary');
  if (runner === commandRunner.id) {
    object(config, nodeId, ['runner', 'command', 'strategy']);
    const node = commandNode(config.command, `${nodeId}.command`, input, output, extraInputs);
    return config.strategy ? withStrategy(node) : node;
  }
  object(config, nodeId, [
    'runner',
    'strategy',
    'prompt',
    'memories',
    'memory',
    'release',
    'permissions',
    'inline',
    'archiveSession',
    'browserLogin',
    'loginProfile',
    'trajectory',
    'executable',
    'model',
    'timeoutMs',
  ]);
  const prompt = string(config.prompt, `${nodeId}.prompt`);
  if (config.browserLogin !== undefined && (runner !== 'agy' || config.browserLogin !== true))
    throw new Error('Browser login requires an explicit AGY opt-in');
  if (
    config.loginProfile !== undefined &&
    (runner !== 'agy' || !isAgyProfileId(config.loginProfile) || config.browserLogin)
  )
    throw new Error('Choose one AGY login mode and a valid local profile ID');
  const memories = strings(
    config.memories === undefined ? [] : config.memories,
    `${nodeId}.memories`,
  );
  if (
    config.archiveSession !== undefined &&
    (runner !== 'codex' || typeof config.archiveSession !== 'boolean')
  )
    throw new Error('Session capture requires a Codex node and an explicit boolean');
  if (
    config.trajectory !== undefined &&
    (config.trajectory !== 'development' || config.archiveSession === true)
  )
    throw new Error('Choose development trajectory capture or a legacy summary');
  const inline = config.inline === true;
  if (config.inline !== undefined && typeof config.inline !== 'boolean')
    throw new Error('Expected a boolean inline mode');
  if (
    inline &&
    (runner !== 'codex' || (config.permissions !== undefined && config.permissions !== 'read-only'))
  )
    throw new Error('Inline outputs require read-only Codex');
  const defaultMode = inline ? 'read-only' : 'workspace-write';
  const permissions = choice(
    config.permissions === undefined ? defaultMode : config.permissions,
    `${nodeId}.permissions`,
    ['workspace-write', 'read-only'],
  );
  const ports = [input, ...Object.keys(extraInputs)];
  const { runner: agent, sandbox, outputSpec } = generatorOptions(runner, permissions, output);
  const node: ExecStepNode = {
    kind: 'exec',
    runner: agent,
    activationMode: 'explicit',
    inputs: { [input]: requiredFile, ...extraInputs },
    outputs: { [output]: file },
    outcomes: ['ok'],
    config: {
      ...(config.browserLogin === true && { browserLogin: true }),
      ...(config.loginProfile && { loginProfile: config.loginProfile }),
      ...(config.trajectory === 'development' && { trajectory: 'development' }),
      ...(config.archiveSession === true && { archiveSession: true }),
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
      ...(inline
        ? { inline: true, stdinInputs: ports }
        : {
            inputFiles: Object.fromEntries(ports.map(port => [port, port])),
          }),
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
  return assets.pin(nodeId, config.strategy ? withStrategy(base) : base, config.release);
}
