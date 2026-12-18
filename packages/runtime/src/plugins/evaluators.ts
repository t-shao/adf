import type { RunnerPlugin } from '@adf/plugin-sdk';
import { shellEvaluatorPlugin } from './shell-evaluator.js';

// Host-maintained catalogue. Registration does not authorize a runner.
export const evaluators: readonly RunnerPlugin[] = [shellEvaluatorPlugin];
export function isEvaluator(runner: Pick<RunnerPlugin, 'id' | 'version'>) {
  return evaluators.some(plugin => plugin.id === runner.id && plugin.version === runner.version);
}
