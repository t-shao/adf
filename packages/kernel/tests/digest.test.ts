import { describe, expect, it } from 'vitest';
import { digestVectors } from '../../../fixtures/scenarios/digest-vectors.js';
import { canonicalJson, computeCanonicalDigest } from '../src/index.js';

describe('shared canonical evidence digests', () => {
  it.each(digestVectors)('matches independent SHA-256 vector $canonical', vector => {
    expect(canonicalJson(vector.value)).toBe(vector.canonical);
    expect(computeCanonicalDigest(vector.value)).toBe(vector.sha256);
  });

  it('does not depend on input key order', () => {
    const baseline = { a: [1, 2], b: true };
    const reordered = { b: true, a: [1, 2] };
    expect(canonicalJson(baseline)).toBe(canonicalJson(reordered));
    expect(computeCanonicalDigest(baseline)).toBe(computeCanonicalDigest(reordered));
  });

  it('changes when evidence values change', () => {
    expect(computeCanonicalDigest({ score: 1 })).not.toBe(computeCanonicalDigest({ score: 2 }));
  });
});
