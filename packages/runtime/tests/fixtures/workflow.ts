import { readFileSync } from 'node:fs';
import type { ExecStepNode } from '@adf/kernel';

export const routerConfig = JSON.parse(
  readFileSync(new URL('./router-config.json', import.meta.url), 'utf8'),
) as Readonly<Record<string, unknown>>;

export function router(
  config: Readonly<Record<string, unknown>> = routerConfig,
  activationMode: 'auto' | 'explicit' = 'explicit',
): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'builtin:router', version: 1 },
    config,
    inputs: {},
    outputs: {},
    outcomes: ['pass', 'reject'],
    activationMode,
  };
}
