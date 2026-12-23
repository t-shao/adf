import { expect, it } from 'vitest';
import { inlineOutputs } from '../src/plugins/codex-inline.js';

function collect(response: string) {
  const size = Buffer.byteLength(response);
  return inlineOutputs(['candidate', 'strategy'], 'message', {
    async putBlobFromWorkspace() {
      return { digest: 'a'.repeat(64), byteLength: size };
    },
    async readBlobUtf8(_digest, maxBytes) {
      if (!maxBytes || size > maxBytes) throw new Error('Limit exceeded');
      return response;
    },
  });
}

it('validates every field before publishing any inline Codex outputs', async () => {
  const source = 'int main() {}\n';
  const valid = { candidate: source, strategy: '分块' };
  const fields = await collect(JSON.stringify(valid));
  expect(fields.get('candidate')).toEqual(Buffer.from(source));
  expect(fields.get('strategy')).toEqual(Buffer.from('分块'));
  for (const invalid of [
    null,
    [],
    { candidate: source },
    { ...valid, path: 'extra' },
    { ...valid, candidate: null },
    { ...valid, strategy: ' \n' },
    { ...valid, candidate: 'bad\0source' },
    { ...valid, strategy: '\uD800' },
  ]) {
    await expect(collect(JSON.stringify(invalid))).rejects.toThrow(/Invalid Codex/);
  }
  await expect(collect('invalid-private-data')).rejects.toThrow(/^Invalid Codex output JSON$/);
  await expect(
    collect(JSON.stringify({ ...valid, candidate: '字'.repeat(90000) })),
  ).rejects.toThrow(/Limit/);
});
