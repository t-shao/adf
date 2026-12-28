import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest } from '@adf/kernel';
import { expect, it } from 'vitest';
import {
  agentIsolationCapability,
  candidateIsolationBackend,
  inspectIsolationCapabilities,
  recheckDeployment,
  unisolatedSelection,
} from '../src/execution/isolation.js';
import { RunArchive } from '../src/host/archive.js';
import {
  loadHostPolicy,
  pinDeployment,
  unisolatedHostFingerprint,
  unisolatedRiskTextVersion,
  withWorkerDeployment,
} from '../src/policy.js';
import { BlobStore } from '../src/storage/blob-store.js';
import { ReceiptStore } from '../src/storage/receipt-store.js';

it('rejects malformed or overbroad policy files without printing credential values', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-policy-'));
  const path = join(directory, 'policy.json');
  try {
    for (const policy of [
      null,
      { trustedExecution: [], debugCredentials: { agy: { OPENAI_API_KEY: 'secret-fixture' } } },
      { trustedExecution: [], debugCredentials: { codex: { AGY_HOME: 'secret-fixture' } } },
      { trustedExecution: [], allowDevelopmentTrajectories: 'true' },
      {
        trustedExecution: [],
        allowDevelopmentTrajectories: true,
        deployment: 'trusted-only',
        trustedBundles: [],
      },
      { trustedExecution: true },
      { trustedExecution: [{ runner: { id: 'shell-exec', version: 1 }, nodeDigest: '*' }] },
      { trustedExecution: [], trustedEvaluators: ['not-a-digest'] },
      { trustedExecution: [], debugCredentials: { OPENAI_API_KEY: 'secret-fixture' } },
      { trustedExecution: [], debugCredentials: { shell: { OPENAI_API_KEY: 'secret-fixture' } } },
      { trustedExecution: [], debugCredentials: { codex: { PATH: 'secret-fixture' } } },
      { trustedExecution: [], debugCredentials: { codex: { OPENAI_API_KEY: 123 } } },
      { trustedExecution: [], allowTrustedExecution: true },
    ]) {
      writeFileSync(path, JSON.stringify(policy));
      expect(() => loadHostPolicy(path)).toThrow(
        /^Invalid (host execution policy|adapter debug credentials)$/,
      );
    }
    writeFileSync(path, '{');
    expect(() => loadHostPolicy(path)).toThrow('Unable to read host policy JSON');
    const source = JSON.stringify(
      {
        trustedExecution: [],
        debugCredentials: { codex: { OPENAI_API_KEY: 'fixture' } },
      },
      null,
      2,
    );
    writeFileSync(path, source);
    const policy = loadHostPolicy(path);
    expect(policy.sourceDigest).toBe(computeCanonicalDigest(source));
    expect(policy.debugCredentials).toStrictEqual({
      codex: { OPENAI_API_KEY: 'fixture' },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('isolates concurrent worker grants and rechecks owner changes at dispatch', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-grants-')));
  try {
    const file = join(root, 'policy.json');
    const consentPath = join(root, 'consent.json');
    writeFileSync(file, JSON.stringify({ trustedExecution: [] }), { mode: 0o600 });
    const standard = loadHostPolicy(file);
    writeFileSync(file, JSON.stringify({ deployment: 'unisolated', trustedExecution: [] }));
    const now = Date.now();
    const consent = {
      operator: 'synthetic',
      scope: ['candidate'],
      riskTextVersion: unisolatedRiskTextVersion(),
      hostFingerprint: unisolatedHostFingerprint(),
      acceptedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 60000).toISOString(),
    };
    writeFileSync(consentPath, JSON.stringify(consent), { mode: 0o600 });
    const policy = loadHostPolicy(file);
    const run = join(root, 'run');
    mkdirSync(run, { mode: 0o700 });
    expect(() => withWorkerDeployment(policy, run, () => {})).toThrow(/deployment/);
    expect(() => pinDeployment(policy, root, true)).toThrow(/new run directory/);
    pinDeployment(policy, run, true);
    const receipts = new ReceiptStore(join(run, 'receipts.sqlite'));
    try {
      expect(new RunArchive('fixture', receipts, new BlobStore(run)).deployment).toBe('unisolated');
    } finally {
      receipts.close();
    }
    expect(() => withWorkerDeployment({ ...policy }, run, () => {})).toThrow(/consent/);
    expect(() => pinDeployment(standard, run)).toThrow(/deployment/);
    const active = withWorkerDeployment(policy, run, async () => {
      await Promise.resolve();
      expect(unisolatedSelection()).toEqual(consent);
      expect(agentIsolationCapability().available).toBe(false);
      expect(candidateIsolationBackend()).toBe('none');
      const probe = inspectIsolationCapabilities();
      if (probe.candidate.available) expect(probe.candidate.backend).not.toBe('none');
      withWorkerDeployment(standard, root, () => expect(unisolatedSelection()).toBeUndefined());
      writeFileSync(consentPath, JSON.stringify({ ...consent, operator: 'changed' }));
      expect(recheckDeployment).toThrow(/consent changed/);
    });
    expect(unisolatedSelection()).toBeUndefined();
    expect(candidateIsolationBackend()).not.toBe('none');
    await active;
    expect(unisolatedSelection()).toBeUndefined();
    writeFileSync(
      consentPath,
      JSON.stringify({ ...consent, expiresAt: new Date(now).toISOString() }),
    );
    const inspection = loadHostPolicy(file, 'status');
    expect(() => withWorkerDeployment(inspection, run, () => {})).toThrow(/expired/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
