import { PassThrough } from 'node:stream';
import { RpcServer, StdioRpcTransport } from '@adf/protocol';
import type { DriverService } from '../../../runtime/src/driver.js';
import { loadHostPolicy } from '../../../runtime/src/policy.js';
import { offlineDriver } from '../../../runtime/tests/fixtures/offline-host.js';
import { RpcClient } from '../../src/legacy-entry.js';
import type { WebOptions } from '../../src/web/server.js';

export async function openFixtureOwner(options: WebOptions): Promise<DriverService> {
  const policy = options.policyPath ? loadHostPolicy(options.policyPath) : undefined;
  const owner = await offlineDriver({
    dataDir: options.dataDir,
    ...(options.allowReadRoots ? { allowReadRoots: options.allowReadRoots } : {}),
    ...(options.repositories ? { repositories: options.repositories } : {}),
    ...(options.trustedCodexExecutables
      ? { trustedCodexExecutables: options.trustedCodexExecutables }
      : {}),
    ...(options.trustedAgyExecutables
      ? { trustedAgyExecutables: options.trustedAgyExecutables }
      : {}),
    ...(policy ? { policy: policy.policy, debugCredentials: policy.debugCredentials } : {}),
  });
  try {
    await owner.recover();
    return owner;
  } catch (error) {
    await owner.waitForIdle();
    owner.close();
    throw error;
  }
}

export function connectFixtureRpc(owner: Awaited<ReturnType<typeof openFixtureOwner>>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const transport = new StdioRpcTransport(new RpcServer(owner), stdin, stdout);
  const serving = transport.serve();
  const client = new RpcClient({ stdin, stdout, stderr });
  return {
    client,
    close: async () => {
      stdin.end();
      await serving;
      stdout.end();
      stderr.end();
    },
  };
}

export async function openFixtureRpc(options: WebOptions) {
  const owner = await openFixtureOwner(options);
  const connection = connectFixtureRpc(owner);
  return {
    client: connection.client,
    close: async () => {
      await connection.close();
      await owner.waitForIdle();
      owner.close();
    },
  };
}
