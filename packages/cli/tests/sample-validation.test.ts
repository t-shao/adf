import { computeCanonicalDigest as digest } from '@adf/kernel';
import { expect, it, vi } from 'vitest';
import { registerStudy, sampleSplit } from '../../../examples/compiler-opt/validation.mjs';

const files = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  readFileSync(path: string) {
    if (!files.has(path)) throw Object.assign(new Error('Missing file'), { code: 'ENOENT' });
    return files.get(path);
  },
  mkdtempSync: () => '/fixture/temporary',
  writeFileSync: (path: string, text: string) => files.set(path, text),
  linkSync: (from: string, to: string) => files.set(to, files.get(from)!),
  rmSync: () => files.delete('/fixture/temporary/study.json'),
}));

const development = [{ text: 'x 0 +', family: 'zero-add' }];
const final = [{ source: { digest: digest('held') }, family: 'unit-product' }];

it('requires stable workload families on both sides of the split', () => {
  const split = sampleSplit(development, final);
  expect(split.development[0]!.family).toBe('zero-add');
  expect(split.final[0]!.family).toBe('unit-product');
  expect(() => sampleSplit([{ text: 'x 0 +', family: '' }], final)).toThrow(/family/);
  expect(() => sampleSplit(development, [{ source: final[0]!.source, family: '' }])).toThrow(
    /Invalid/,
  );
  expect(() => sampleSplit(development, [{ ...final[0]!, family: 'zero-add' }])).toThrow(
    /crosses partitions/,
  );
  expect(() => sampleSplit([...development, { text: 'x 0 +', family: 'other' }], final)).toThrow(
    /Conflicting/,
  );
});

it('reuses a canonically identical study and rejects a conflict before registering a split', () => {
  const path = '/fixture/study-learn.json';
  const split = sampleSplit(development, final);
  const hypothesis = {
    asset: { kind: 'prompt' as const, id: 'prompt' },
    mechanism: 'fold',
    evidence: ['one'],
    guard: 'correctness',
    prediction: 'faster',
  };
  const study = { split, hypothesis };
  const rsi = { registerSplit: vi.fn() };
  registerStudy(path, study, rsi);
  expect(JSON.parse(files.get(path)!)).toStrictEqual(study);
  const saved = JSON.stringify({ hypothesis, split });
  files.set(path, saved);
  registerStudy(path, study, rsi);
  expect(files.get(path)).toBe(saved);
  expect(() =>
    registerStudy(path, { split, hypothesis: { ...hypothesis, mechanism: 'other' } }, rsi),
  ).toThrow(/Conflicting compiler study/);
  expect(rsi.registerSplit).toHaveBeenCalledTimes(2);
  expect(files.get(path)).toBe(saved);
});
