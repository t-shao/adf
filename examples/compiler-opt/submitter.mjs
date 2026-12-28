import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Workspace, WorkflowRegistry, forkRequest } from '../../packages/cli/dist/index.js';
import { RpcFault } from '../../packages/protocol/dist/index.js';

// The owner chooses a fixed entry point and registry. The request carries only task data.
export function explorationSubmitter(args, entry) {
  if (!args.includes('--allow-explore')) return;
  const flag = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
  };
  const directory = flag('--data-dir');
  const registry = flag('--registry');
  return request => new Promise((resolve, reject) => {
    const child = fork(new URL(entry), [directory, registry], {
      detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Exploration not confirmed')));
    child.once('message', value => {
      child.unref();
      if (value === 'started') resolve('started');
      else if (['stale_conflict', 'invalid_params', 'idempotency_conflict', 'driver_busy'].includes(value))
        reject(new RpcFault(value));
      else reject(new Error('Exploration not confirmed'));
    });
    child.send(request, error => { if (error) reject(error); });
  });
}

export function serveExplorationWorker(workflows, entry) {
  if (!process.send || process.argv[1] !== fileURLToPath(entry)) return false;
  process.once('message', async input => {
    let started = false;
    const acknowledge = () => {
      if (started) return;
      started = true;
      process.send('started', () => process.disconnect());
    };
    try {
      const workspace = await Workspace.open(process.argv[2], process.argv[3], false, new WorkflowRegistry(workflows));
      await workspace.write(writer => writer.fork(forkRequest(input), acknowledge));
      acknowledge();
    } catch (error) {
      if (!started) process.send(error.rpcError?.data?.code ?? 'unknown', () => process.disconnect());
      process.exitCode = 1;
    }
  });
  return true;
}
