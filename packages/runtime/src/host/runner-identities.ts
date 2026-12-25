import type { ExecStepNode } from '@adf/kernel';

type Runner = ExecStepNode['runner'];
type AgentInput = 'memory' | 'textAssets' | 'guidance';

// Host policy pins exact versions independently of plugin registration.
export const commandRunner = Object.freeze({ id: 'shell-exec', version: 1 });
export const evaluationRunner = Object.freeze({ id: 'shell-evaluator', version: 1 });
const agents: readonly { runner: Runner; inputs: readonly AgentInput[] }[] = [
  {
    runner: Object.freeze({ id: 'codex', version: 1 }),
    inputs: ['memory', 'textAssets', 'guidance'],
  },
  { runner: Object.freeze({ id: 'agy', version: 1 }), inputs: [] },
];
export const admitted = Object.freeze(agents.map(agent => agent.runner));

function agentPolicy(runner: Runner) {
  return agents.find(
    ({ runner: entry }) => entry.id === runner.id && entry.version === runner.version,
  );
}

export function admittedAgent(runner: Runner) {
  return agentPolicy(runner)?.runner;
}

export function admitsAgentInput(runner: Runner, input: AgentInput) {
  return agentPolicy(runner)?.inputs.includes(input) ?? false;
}
