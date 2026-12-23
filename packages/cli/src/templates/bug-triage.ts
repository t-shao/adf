import type { ExecStepNode } from '@adf/kernel';
import type { TemplateAssets } from './assets.js';
import { type Config, object } from './validation.js';
import { commandNode, file, generatorNode, requiredFile } from './workflow.js';

function verifier(raw: unknown): ExecStepNode {
  const { regression, ...command } = object(raw, 'verify', [
    'executable',
    'args',
    'timeoutMs',
    'regression',
  ]);
  if (regression !== undefined && typeof regression !== 'boolean')
    throw new Error('Expected a boolean regression output');
  const node = commandNode(command, 'verify', 'candidate');
  if (!regression) return node;
  return {
    ...node,
    outputs: { regression: file },
    config: {
      ...node.config,
      outputSpecs: { regression: { kind: 'file', relativePath: 'regression' } },
    },
  };
}

/** Exact worker contracts used by orchestration. */
export function bugTriageExecutionNodes(config: Config, assets: TemplateAssets) {
  const fix = generatorNode(config.fix, 'fix', 'diagnosis', 'candidate', assets, {
    reproduction: requiredFile,
    previous: { ...file, required: false },
  });
  return {
    reproduce: commandNode(config.reproduce, 'reproduce', 'source', 'reproduction'),
    diagnose: generatorNode(config.diagnose, 'diagnose', 'reproduction', 'diagnosis', assets),
    fix,
    verify: verifier(config.verify),
  };
}
