import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest } from '@adf/kernel';
import { expect, it } from 'vitest';
import { loadHostPolicy } from '../src/policy.js';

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
