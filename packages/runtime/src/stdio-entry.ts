import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { RpcServer, StdioRpcTransport } from '@adf/protocol';
import { DriverService } from './driver.js';
import { connectOwnerSocket, listenOwnerSocket, proxyStdio } from './ipc/socket-server.js';
import { loadHostPolicy, trustedOnlyNotice, unisolatedNotice } from './policy.js';
import { normalizeDataDir, OwnerLock } from './storage/owner-lock.js';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      repo: { type: 'string', multiple: true },
      'allow-read-root': { type: 'string', multiple: true },
      'codex-executable': { type: 'string', multiple: true },
      'agy-executable': { type: 'string', multiple: true },
      policy: { type: 'string' },
      'policy-file': { type: 'string' },
      'langgraph-orchestration': { type: 'boolean' },
    },
  });
  if (!values['data-dir']) {
    throw new Error('--data-dir is required');
  }
  const dataDir = normalizeDataDir(values['data-dir']);
  const owner = OwnerLock.tryAcquire(dataDir);
  if (!owner) {
    if (
      values.policy !== undefined ||
      values['policy-file'] !== undefined ||
      values['langgraph-orchestration']
    ) {
      process.stderr.write(
        'ADF: attaching to the existing Driver owner; local policy and orchestration options are not applied.\n',
      );
    }
    const path = join(dataDir, 'driver.sock');
    try {
      const socket = await connectOwnerSocket(path);
      await proxyStdio(socket, process.stdin, process.stdout);
    } catch (error) {
      // Retain the request ID and keep stdout strictly NDJSON on owner timeout.
      await new StdioRpcTransport(
        new RpcServer({
          handle: async () => {
            throw error;
          },
        }),
        process.stdin,
        process.stdout,
      ).serve();
    }
    return;
  }
  try {
    if (values.policy !== undefined && values['policy-file'] !== undefined) {
      throw new Error('Specify only one of --policy and --policy-file');
    }
    const policyPath = values.policy ?? values['policy-file'];
    const policy = policyPath === undefined ? undefined : loadHostPolicy(policyPath);
    const driver = new DriverService({
      ...policy,
      dataDir,
      owner,
      langGraphOrchestration: values['langgraph-orchestration'] ?? false,
      allowReadRoots: values['allow-read-root'] ?? [],
      trustedCodexExecutables: values['codex-executable'] ?? [],
      trustedAgyExecutables: values['agy-executable'] ?? [],
      repositories: Object.fromEntries(
        (values.repo ?? []).map(pair => {
          const split = pair.indexOf('=');
          if (split <= 0 || split === pair.length - 1) {
            throw new Error('Expected --repo <id>=<path>');
          }
          return [pair.slice(0, split), pair.slice(split + 1)];
        }),
      ),
    });
    try {
      if (policy?.trustedOnly) process.stderr.write(`${trustedOnlyNotice}\n`);
      if (policy?.unisolated) process.stderr.write(`${unisolatedNotice}\n`);
      await driver.recover();
      const server = await listenOwnerSocket(owner, driver);
      try {
        await new StdioRpcTransport(new RpcServer(driver), process.stdin, process.stdout).serve();
      } finally {
        await driver.waitForIdle();
        await new Promise<void>((resolve, reject) => {
          server.close(error => (error ? reject(error) : resolve()));
        });
      }
    } finally {
      await driver.waitForIdle();
      driver.close();
    }
  } finally {
    owner.release();
  }
}

main().catch(error => {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
});
