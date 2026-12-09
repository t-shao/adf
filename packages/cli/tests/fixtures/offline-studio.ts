import { loadHostPolicy } from '@adf/runtime';
import {
  FIXTURE_ISOLATION,
  fixtureHostEnabled,
  hasOfflineAgent,
} from '../../../runtime/tests/fixtures/offline-host.js';
import { serveStudioHttp, startWebServer, type WebOptions } from '../../src/web/server.js';
import { connectFixtureRpc, openFixtureOwner } from './offline-rpc.js';

type Owner = Awaited<ReturnType<typeof openFixtureOwner>>;
const owners = new Map<string, Owner>();

export async function startFixtureStudio(options: WebOptions) {
  // Real system tests and previously unregistered tools retain the real Driver.
  const attached = owners.get(options.dataDir);
  const hasFixture = [
    ...(options.trustedCodexExecutables ?? []),
    ...(options.trustedAgyExecutables ?? []),
  ].some(hasOfflineAgent);
  if (!fixtureHostEnabled || (!attached && !hasFixture)) return startWebServer(options);

  const policy = options.policyPath ? loadHostPolicy(options.policyPath) : undefined;
  const owner = attached ?? (await openFixtureOwner(options));
  if (!attached) owners.set(options.dataDir, owner);
  const connection = connectFixtureRpc(owner);
  const client = connection.client;
  const response = await client.call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'adf-web-fixture', version: '1', language: 'typescript' },
  });
  if ('error' in response) throw new Error(response.error.message);
  const policySecrets = [
    ...Object.values(policy?.debugCredentials.codex ?? {}),
    ...Object.values(policy?.debugCredentials.agy ?? {}),
  ];
  return serveStudioHttp(options, client, {
    policySynced: !attached,
    policySecrets,
    agentIsolationEvidence: () => FIXTURE_ISOLATION,
    close: async () => {
      await connection.close();
      if (!attached) {
        await owner.waitForIdle();
        owner.close();
        owners.delete(options.dataDir);
      }
    },
  });
}
