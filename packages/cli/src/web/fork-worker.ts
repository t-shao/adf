import { RpcFault } from '@adf/protocol';
import { forkRequest } from '../exploration.js';
import { Workspace } from '../workspace.js';

// Single request, no listener after acknowledgement. The graph and its receipts own progress.
function notify(value: string) {
  if (!process.connected) return;
  process.send?.(value, () => {
    if (process.connected) process.disconnect?.();
  });
}
process.once('message', async input => {
  let accepted = false;
  const acknowledge = () => {
    if (!accepted) notify('started');
    accepted = true;
  };
  try {
    const request = forkRequest(input);
    const workspace = await Workspace.open(process.argv[2]!, process.argv[3]!, false);
    await workspace.write(writer => writer.fork(request, acknowledge));
    acknowledge();
  } catch (error) {
    if (!accepted)
      notify(error instanceof RpcFault ? (error.rpcError.data?.code ?? 'unknown') : 'unknown');
    process.exitCode = 1;
  }
});
