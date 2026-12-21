import type { RunnerPlugin } from '@adf/plugin-sdk';
import { RpcFault } from '@adf/protocol';
import { agentAdapters } from './agent-adapters.js';
import { evaluators } from './evaluators.js';
import { routerPlugin } from './router.js';
import { shellExecPlugin } from './shell-exec.js';

const builtins = [routerPlugin, shellExecPlugin, ...evaluators];
const defaults = [...builtins, ...agentAdapters.map(adapter => adapter.plugin)];

export class PluginRegistry {
  private readonly plugins = new Map<string, RunnerPlugin>();

  static withAgents(bind: (plugin: RunnerPlugin) => RunnerPlugin) {
    return new PluginRegistry([...builtins, ...agentAdapters.map(adapter => bind(adapter.plugin))]);
  }

  /** Compatibility for hosts that supply their own Codex plugin. */
  static withCodex(plugin: RunnerPlugin) {
    return PluginRegistry.withAgents(current => (current.id === 'codex' ? plugin : current));
  }

  constructor(plugins: readonly RunnerPlugin[] = defaults) {
    for (const plugin of plugins) {
      const key = this.key(plugin);
      if (this.plugins.has(key)) {
        throw new Error(`Duplicate plugin: ${key}`);
      }
      this.plugins.set(key, plugin);
    }
  }

  private key(runner: { readonly id: string; readonly version: number }): string {
    return `${runner.id}@${runner.version}`;
  }

  get(runner: { readonly id: string; readonly version: number }): RunnerPlugin {
    const plugin = this.plugins.get(this.key(runner));
    if (!plugin) {
      throw new RpcFault('validation_failed', `Unknown plugin: ${this.key(runner)}`);
    }
    return plugin;
  }
}
