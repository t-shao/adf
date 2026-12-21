import type { ExecStepNode } from '@adf/kernel';
import { memoryPort, validMemoryPort } from '../plugins/agent-memory.js';
import { fields, memoryTopics } from './feedback/scope.js';
import { admitsAgentInput } from './runner-identities.js';

/** The port and allowed topics are part of exact-node authorization. */
export function withMemory(node: ExecStepNode, declaration: unknown): ExecStepNode {
  if (
    !admitsAgentInput(node.runner, 'memory') ||
    !fields(declaration, ['topics']) ||
    Object.hasOwn(node.inputs, memoryPort) ||
    node.config.memory !== undefined
  ) {
    throw new Error('Invalid memory declaration or runner');
  }
  const topics = memoryTopics(declaration.topics);
  return {
    ...node,
    inputs: { ...node.inputs, [memoryPort]: { kind: 'json', required: true } },
    config: { ...node.config, memory: { topics } },
  };
}

export function declaredTopics(node: ExecStepNode, allowed: readonly string[]) {
  const { memory, inputFiles, stdinInputs } = node.config;
  if (
    !fields(memory, ['topics']) ||
    !admitsAgentInput(node.runner, 'memory') ||
    !validMemoryPort(node.inputs, inputFiles, stdinInputs)
  ) {
    throw new Error('Invalid memory input');
  }
  return memoryTopics(memory.topics, allowed);
}
