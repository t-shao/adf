import { parseArgs } from 'node:util';
import { RpcServer, StdioRpcTransport } from '@adf/protocol';
import { DriverService } from './driver.js';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      'allow-read-root': { type: 'string', multiple: true },
    },
  });
  if (!values['data-dir']) {
    throw new Error('--data-dir is required');
  }
  const driver = new DriverService({
    dataDir: values['data-dir'],
    allowReadRoots: values['allow-read-root'] ?? [],
  });
  await new StdioRpcTransport(new RpcServer(driver), process.stdin, process.stdout).serve();
}

main().catch(error => {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
});
