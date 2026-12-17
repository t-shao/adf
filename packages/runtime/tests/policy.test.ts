import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadHostPolicy, normalizeDebugCredentials } from '../src/policy.js';

it('normalizes legacy keys only to Codex and keeps structured adapter credentials separate', () => {
  expect(
    normalizeDebugCredentials({
      CODEX_HOME: '/fixture',
      OPENAI_API_KEY: 'codex',
      AGY_HOME: '/ignored',
      PATH: '/ignored',
    }),
  ).toStrictEqual({ codex: { CODEX_HOME: '/fixture', OPENAI_API_KEY: 'codex' } });
  expect(
    normalizeDebugCredentials({
      codex: { OPENAI_API_KEY: 'codex', AGY_HOME: '/ignored' },
      agy: { AGY_HOME: '/agy', GEMINI_API_KEY: 'agy', OPENAI_API_KEY: 'ignored' },
    }),
  ).toStrictEqual({
    codex: { OPENAI_API_KEY: 'codex' },
    agy: { AGY_HOME: '/agy', GEMINI_API_KEY: 'agy' },
  });
});

it('rejects malformed or overbroad policy files without printing credential values', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-policy-'));
  const path = join(directory, 'policy.json');
  try {
    for (const policy of [
      null,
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
    writeFileSync(
      path,
      JSON.stringify({
        trustedExecution: [],
        debugCredentials: { codex: { OPENAI_API_KEY: 'fixture' } },
      }),
    );
    expect(loadHostPolicy(path).debugCredentials).toStrictEqual({
      codex: { OPENAI_API_KEY: 'fixture' },
      agy: {},
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
