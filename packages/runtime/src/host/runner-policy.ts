import type { ExecStepNode } from '@adf/kernel';
import { Compiler } from '../compiler.js';
import {
  type AdapterDebugCredentials,
  agentAdapter,
  agentAdapters,
} from '../plugins/agent-adapters.js';
import { PluginRegistry } from '../plugins/registry.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { MemoryRun } from './memory/run.js';
import { agentMemory } from './memory/tool.js';
import {
  admitsAgentInput,
  admitted,
  admittedAgent,
  commandRunner,
  evaluationRunner,
} from './runner-identities.js';

type Runner = ExecStepNode['runner'];

export type RunnerGrants = Readonly<Record<string, { readonly executable: string }>>;

export function admittedRunner(id: string) {
  const runner = admitted.find(entry => entry.id === id);
  if (!runner || !agentAdapter(runner)) throw new Error('Unsupported agent');
  return runner;
}

export function createHostCompiler(blobs: BlobStore, runners: RunnerGrants, memory?: MemoryRun) {
  const toolchains = Object.fromEntries(
    Object.entries(runners).map(([id, { executable }]) => [
      admittedRunner(id).id,
      { executables: [executable] },
    ]),
  );
  const tools = memory && agentMemory(memory, blobs.dataDir);
  const registry = tools
    ? PluginRegistry.withAgents(plugin => {
        if (!Object.hasOwn(runners, plugin.id) || !admitsAgentInput(plugin, 'memory'))
          return plugin;
        const bind = agentAdapter(plugin)?.withMemory;
        if (!bind) throw new Error('Agent has no memory adapter');
        return bind(tools);
      })
    : new PluginRegistry();
  return new Compiler(registry, blobs, { toolchains });
}

export function reviewAgent(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    value.kind !== 'agent_execution' ||
    !('runner' in value)
  )
    return undefined;
  const runner = value.runner;
  if (
    !runner ||
    typeof runner !== 'object' ||
    !('id' in runner) ||
    !('version' in runner) ||
    typeof runner.id !== 'string' ||
    typeof runner.version !== 'number'
  )
    return undefined;
  return admittedAgent({ id: runner.id, version: runner.version });
}

export function resolveRunnerRole(runner: Runner, runners: RunnerGrants) {
  if (runner.version === commandRunner.version && runner.id === commandRunner.id) return 'command';
  if (runner.version === evaluationRunner.version && runner.id === evaluationRunner.id)
    return 'evaluator';
  if (Object.hasOwn(runners, runner.id) && admittedAgent(runner)) return 'agent';
  return undefined;
}

export function validateRunnerCredentials(
  credentials: AdapterDebugCredentials,
  runners: RunnerGrants,
) {
  const scopes = new Set(Object.keys(runners).map(id => agentAdapter(admittedRunner(id))?.scope));
  const configured = Object.keys(credentials);
  if (
    configured.length !== scopes.size ||
    configured.some(scope => !scopes.has(scope) || !Object.keys(credentials[scope] ?? {}).length)
  )
    throw new Error('Agent credentials must match the enabled adapters');
}

export const generatorIds = Object.freeze([
  ...agentAdapters.map(adapter => adapter.plugin.id),
  commandRunner.id,
]);

export function generatorOptions(id: string, permissions: string, output: string) {
  const adapter = agentAdapters.find(entry => entry.plugin.id === id);
  if (!adapter) throw new Error('Unknown generator');
  return {
    runner: { id, version: adapter.plugin.version },
    ...adapter.template(permissions, output),
  };
}
