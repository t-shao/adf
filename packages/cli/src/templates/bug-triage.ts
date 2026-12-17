import type { TemplateAssets } from './assets.js';
import type { Config } from './validation.js';
import { commandNode, file, generatorNode, requiredFile } from './workflow.js';

/** Exact worker contracts used by native orchestration. */
export function bugTriageExecutionNodes(config: Config, assets: TemplateAssets) {
  const fix = generatorNode(config.fix, 'fix', 'diagnosis', 'candidate', assets, {
    reproduction: requiredFile,
    previous: { ...file, required: false },
  });
  return {
    reproduce: commandNode(config.reproduce, 'reproduce', 'source', 'reproduction'),
    diagnose: generatorNode(config.diagnose, 'diagnose', 'reproduction', 'diagnosis', assets),
    fix,
    verify: commandNode(config.verify, 'verify', 'candidate'),
  };
}
