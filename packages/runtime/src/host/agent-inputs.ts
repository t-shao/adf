import type { ExecStepNode } from '@adf/kernel';
import { memoryPort, validMemoryPort } from '../plugins/agent-memory.js';
import {
  type FeedbackPolicy,
  fields,
  grantedPorts,
  memoryTopics,
  sourcePorts,
} from './feedback/scope.js';
import { admitsAgentInput } from './runner-identities.js';

/** The port and allowed topics are part of exact-node authorization. */
export function withMemory(node: ExecStepNode, declaration: unknown): ExecStepNode {
  if (
    !admitsAgentInput(node.runner, 'memory') ||
    !fields(declaration, ['topics', 'sources']) ||
    Object.hasOwn(node.inputs, memoryPort) ||
    node.config.memory !== undefined
  ) {
    throw new Error('Invalid memory declaration or runner');
  }
  const topics = memoryTopics(declaration.topics);
  const sources = declaration.sources === undefined ? undefined : sourcePorts(declaration.sources);
  return {
    ...node,
    inputs: { ...node.inputs, [memoryPort]: { kind: 'json', required: true } },
    config: { ...node.config, memory: { topics, ...(sources && { sources }) } },
  };
}

export function memoryDeclaration(
  node: ExecStepNode,
  allowed: readonly string[],
  ports?: readonly string[],
) {
  const { memory, inputFiles, stdinInputs } = node.config;
  if (
    !fields(memory, ['topics', 'sources']) ||
    !admitsAgentInput(node.runner, 'memory') ||
    !validMemoryPort(node.inputs, inputFiles, stdinInputs)
  ) {
    throw new Error('Invalid memory input');
  }
  return {
    topics: memoryTopics(memory.topics, allowed),
    ...(memory.sources !== undefined && { sources: sourcePorts(memory.sources, ports) }),
  };
}

export function declaredTopics(node: ExecStepNode, allowed: readonly string[]) {
  return memoryDeclaration(node, allowed).topics;
}

/** Use the same node and owner grants for live snapshots, reviews and read-only views. */
export function approvedMemory(
  node: ExecStepNode,
  owner: FeedbackPolicy,
  workflow: string,
  role: string,
) {
  return memoryDeclaration(node, owner.topics, grantedPorts(owner, workflow, role));
}
