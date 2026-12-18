import type { ExecStepNode } from '@adf/kernel';

type Runner = ExecStepNode['runner'];

// Host policy pins exact versions independently of plugin registration.
export const commandRunner = Object.freeze({ id: 'shell-exec', version: 1 });
export const evaluationRunner = Object.freeze({ id: 'shell-evaluator', version: 1 });
export const admitted: readonly Runner[] = Object.freeze([
  Object.freeze({ id: 'codex', version: 1 }),
]);

export function admittedAgent(runner: Runner) {
  return admitted.find(entry => entry.id === runner.id && entry.version === runner.version);
}
