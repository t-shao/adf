import { fork } from 'node:child_process';
import { RpcFault } from '@adf/protocol';
import type { ForkRequest } from '../exploration.js';
import { localGraphEnv } from '../graph-env.js';

/** External submitters can queue the same immutable request for workflow.fork.
 * Return started only after the new binding is visible in this workspace. */
export type ExplorationSubmitter = (request: ForkRequest) => Promise<'queued' | 'started'>;

export function localSubmitter(directory: string, registry: string): ExplorationSubmitter {
  return request =>
    new Promise((resolve, reject) => {
      const child = fork(new URL('./fork-worker.js', import.meta.url), [directory, registry], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
        env: { ...process.env, ...localGraphEnv },
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Exploration not confirmed')));
      child.once('message', value => {
        child.unref();
        if (value === 'started') resolve('started');
        else if (
          value === 'stale_conflict' ||
          value === 'invalid_params' ||
          value === 'idempotency_conflict' ||
          value === 'driver_busy'
        )
          reject(new RpcFault(value));
        else reject(new Error('Exploration not confirmed'));
      });
      child.send(request, error => {
        if (error) reject(error);
      });
    });
}
