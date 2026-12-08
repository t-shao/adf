import type { CompiledEnvelope } from '@adf/kernel';
import { describe, expect, it } from 'vitest';
import {
  computeBindingDigest,
  computeCanonicalDigest,
  computeEnvelopeDiff,
  computeEnvelopeDigest,
  validCompiledEnvelope,
} from '../src/index.js';

function envelope(payload: Readonly<Record<string, unknown>>): CompiledEnvelope {
  const content = { plugin: { id: 'builtin:router', version: 1 }, inputs: [], payload };
  return { ...content, envelopeDigest: computeEnvelopeDigest(content) };
}

describe('SDK contract', () => {
  it('reexports the kernel digest and validation functions', () => {
    const compiled = envelope({ value: 1 });
    expect(validCompiledEnvelope(compiled)).toBe(true);
    expect(computeEnvelopeDigest(compiled)).toBe(compiled.envelopeDigest);
    expect(computeBindingDigest([])).toBe(computeCanonicalDigest({ bindings: [] }));
  });

  it('ignores object key order and reports fixed field order', () => {
    const before = envelope({ first: 1, second: 2 });
    expect(computeEnvelopeDiff(before, envelope({ second: 2, first: 1 }))).toStrictEqual({
      entries: [],
    });
    const right = {
      ...envelope({ first: 2 }),
      plugin: { id: 'other', version: 1 },
      instructions: 'new',
      lateBoundNotes: ['note'],
    };
    expect(computeEnvelopeDiff(before, right).entries.map(entry => entry.field)).toStrictEqual([
      'plugin',
      'instructions',
      'payload',
      'lateBoundNotes',
      'envelopeDigest',
    ]);
  });

  it('distinguishes absent fields from empty ordered arrays', () => {
    const before = envelope({});
    const after = { ...before, skills: [] };
    expect(computeEnvelopeDiff(before, after)).toStrictEqual({
      entries: [{ field: 'skills', right: [] }],
    });
  });
});
