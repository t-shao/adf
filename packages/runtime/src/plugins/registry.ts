import type { RunnerPlugin } from '@adf/plugin-sdk';
import { RpcFault } from '@adf/protocol';
import { agyPlugin } from './agy.js';
import { codexPlugin } from './codex.js';
import { routerPlugin } from './router.js';
import { shellEvaluatorPlugin } from './shell-evaluator.js';
import { shellExecPlugin } from './shell-exec.js';

export class PluginRegistry {
  private readonly plugins = new Map<string, RunnerPlugin>();

  constructor(
    plugins: readonly RunnerPlugin[] = [
      routerPlugin,
      shellExecPlugin,
      shellEvaluatorPlugin,
      codexPlugin,
      agyPlugin,
    ],
  ) {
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
