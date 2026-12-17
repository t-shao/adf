import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { bundleFor, router } from '../../runtime/tests/fixtures/workflow.js';
import { startWebServer } from '../src/web/server.js';
import { publicDriver } from './fixtures/public-driver.js';

it('reports the actual trusted-only owner profile through the public Web entry', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-trusted-web-'));
  const policyPath = join(directory, 'policy.json');
  const workflow = bundleFor({ route: router(undefined, 'auto') });
  writeFileSync(
    policyPath,
    JSON.stringify({
      deployment: 'trusted-only',
      trustedExecution: [],
      trustedBundles: [workflow.bundleDigest],
    }),
    { mode: 0o600 },
  );
  try {
    const dataDir = join(directory, 'data');
    const web = await startWebServer({ dataDir, policyPath });
    try {
      const driver = await publicDriver(dataDir, ['--policy', policyPath]);
      try {
        expect(
          await driver.call('run', {
            runId: 'web',
            runMode: 'debug',
            bundle: workflow,
            idempotencyKey: 'run',
            entryArtifacts: {},
            parameters: { route: { score: 12 } },
          }),
        ).toMatchObject({ status: 'completed' });
      } finally {
        await driver.close();
      }
      const origin = `http://127.0.0.1:${web.port}`;
      const response = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ADF-Session-Token': web.sessionToken,
          Origin: origin,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'inspect',
          params: { runId: 'web' },
        }),
      });
      expect(response.headers.get('X-ADF-Deployment')).toBe('trusted-only');
      expect(response.headers.get('X-ADF-Policy-Synced')).toBe('true');
      expect(await response.json()).toMatchObject({ result: { run: { status: 'completed' } } });
      // An attaching Web instance does not replace the existing owner's policy.
      const attached = await startWebServer({ dataDir });
      try {
        const page = await fetch(`http://127.0.0.1:${attached.port}/`);
        expect(page.headers.get('X-ADF-Deployment')).toBe('trusted-only');
        expect(page.headers.get('X-ADF-Policy-Synced')).toBe('false');
      } finally {
        await attached.close();
      }
    } finally {
      await web.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does not silently use a standard owner when Web explicitly requests trusted-only', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-trusted-mismatch-'));
  const dataDir = join(directory, 'data');
  const policyPath = join(directory, 'policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      deployment: 'trusted-only',
      trustedExecution: [],
      trustedBundles: [],
    }),
  );
  try {
    const standard = await startWebServer({ dataDir });
    try {
      await expect(startWebServer({ dataDir, policyPath })).rejects.toThrow(
        'existing Driver owner is standard',
      );
      const cli = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url)),
          'inspect',
          '--data-dir',
          dataDir,
          '--policy',
          policyPath,
        ],
        { encoding: 'utf8', timeout: 10_000 },
      );
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain('existing Driver owner is standard');
    } finally {
      await standard.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
