import {
  computeBundleDigest,
  computeGraphDigest,
  type EdgeDef,
  type ExecStepNode,
  type GraphDef,
  type WorkflowBundle,
} from '@adf/kernel';
import type { TemplateAssets } from './assets.js';
import { choice, object, positiveInteger, string, strings } from './validation.js';

export const file = { kind: 'file' } as const;
export const requiredFile = { ...file, required: true };
export const report = { kind: 'eval-report' } as const;

export interface EditableNode {
  readonly graphId: string;
  readonly nodeId: string;
  readonly fields: readonly ('prompt' | 'memories' | 'routerThreshold')[];
}

export function edge(from: string, outcome: string, target: string, exit = false): EdgeDef {
  return {
    id: `${from}:${outcome}`,
    from,
    outcome,
    to: exit ? { kind: 'graph_outcome', outcome: target } : { kind: 'node', nodeId: target },
  };
}

export function bundle(root: GraphDef, body: GraphDef): WorkflowBundle {
  const entry = computeGraphDigest(root);
  const core = {
    irVersion: 'wf.ir/v1' as const,
    entry,
    graphs: { [entry]: root, [computeGraphDigest(body)]: body },
  };
  return { ...core, bundleDigest: computeBundleDigest(core) };
}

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
    runner: { id: 'shell-exec', version: 1 },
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
  const runner = choice(config.runner, `${nodeId}.runner`, ['codex', 'agy', 'shell-exec']);
  if (runner === 'shell-exec') {
    object(config, nodeId, ['runner', 'command']);
    return commandNode(config.command, `${nodeId}.command`, input, output, extraInputs);
  }
  object(config, nodeId, [
    'runner',
    'prompt',
    'memories',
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
  if (runner === 'agy' && permissions !== 'workspace-write') {
    throw new Error(`${nodeId}.permissions: agy supports workspace-write only`);
  }
  return {
    kind: 'exec',
    runner: { id: runner, version: 1 },
    activationMode: 'explicit',
    inputs: { [input]: requiredFile, ...extraInputs },
    outputs: { [output]: file },
    outcomes: ['ok'],
    config: {
      promptRef: assets.asset(`${nodeId}-prompt`, 'prompt', prompt),
      memories: memories.map((memory, index) =>
        assets.asset(`${nodeId}-memory-${index + 1}`, 'memory', memory),
      ),
      sandbox: runner === 'codex' ? permissions : true,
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
          ...(permissions === 'workspace-write'
            ? { relativePath: output }
            : runner === 'codex'
              ? { fromLastMessage: true }
              : { fromResponse: true }),
        },
      },
      successOutcome: 'ok',
    },
  };
}
