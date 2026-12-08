import type { GraphDef, WorkflowBundle } from './types.js';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Copy JSON data into its persistent representation without changing key order. */
export function normalizeJsonValue<T>(value: T): T {
  const active = new Set<object>();

  function normalize(inputValue: unknown): unknown {
    if (inputValue === null || typeof inputValue === 'string' || typeof inputValue === 'boolean') {
      return inputValue;
    }
    if (typeof inputValue === 'number' && Number.isFinite(inputValue)) {
      return Object.is(inputValue, -0) ? 0 : inputValue;
    }
    if (typeof inputValue !== 'object' || inputValue === null) {
      throw new TypeError('Invalid canonical JSON value');
    }
    if (active.has(inputValue)) {
      throw new TypeError('Cyclic canonical JSON value');
    }
    if (Object.getOwnPropertySymbols(inputValue).length) {
      throw new TypeError('Symbol key');
    }

    active.add(inputValue);
    try {
      if (Array.isArray(inputValue)) {
        const result: unknown[] = [];
        for (let i = 0; i < inputValue.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(inputValue, i);
          if (!descriptor || !('value' in descriptor)) {
            throw new TypeError('Expected JSON array element');
          }
          result.push(normalize(descriptor.value));
        }
        return result;
      }
      if (!isPlainObject(inputValue)) {
        throw new TypeError('Expected plain object');
      }

      const pairs: [string, unknown][] = [];
      for (const key of Object.keys(inputValue)) {
        const descriptor = Object.getOwnPropertyDescriptor(inputValue, key);
        if (!descriptor || !('value' in descriptor)) {
          throw new TypeError('Expected JSON data property');
        }
        if (descriptor.value !== undefined) {
          pairs.push([key, normalize(descriptor.value)]);
        }
      }
      return Object.fromEntries(pairs);
    } finally {
      active.delete(inputValue);
    }
  }

  return normalize(value) as T;
}

export function canonicalJson(value: unknown): string {
  function encode(inputValue: unknown): string {
    if (inputValue === null || typeof inputValue !== 'object') {
      return JSON.stringify(inputValue);
    }
    if (Array.isArray(inputValue)) {
      return `[${inputValue.map(encode).join(',')}]`;
    }
    const object = inputValue as Record<string, unknown>;
    return (
      '{' +
      Object.keys(object)
        .sort()
        .map(key => `${JSON.stringify(key)}:${encode(object[key])}`)
        .join(',') +
      '}'
    );
  }

  return encode(normalizeJsonValue(value));
}

const ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
export function sha256(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const data = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  data.set(bytes);
  data[bytes.length] = 128;
  const view = new DataView(data.buffer);
  view.setBigUint64(data.length - 8, BigInt(bytes.length) * 8n);
  const hashWords = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const schedule = new Uint32Array(64);
  for (let blockOffset = 0; blockOffset < data.length; blockOffset += 64) {
    for (let i = 0; i < 16; i++) {
      schedule[i] = view.getUint32(blockOffset + i * 4);
    }
    for (let i = 16; i < 64; i++) {
      const x = schedule[i - 15]!;
      const y = schedule[i - 2]!;
      schedule[i] =
        (schedule[i - 16]! +
          (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) +
          schedule[i - 7]! +
          (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10))) >>>
        0;
    }
    let [a, b, c, d, e, f, g, j] = hashWords as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < 64; i++) {
      const t1 =
        (j +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          ROUND_CONSTANTS[i]! +
          schedule[i]!) >>>
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      j = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, j].forEach((word, i) => {
      hashWords[i] = (hashWords[i]! + word) >>> 0;
    });
  }
  return hashWords.map(word => word.toString(16).padStart(8, '0')).join('');
}
export const computeCanonicalDigest = (value: unknown): string => sha256(canonicalJson(value));
export const computeGraphDigest = (graph: GraphDef): string => computeCanonicalDigest(graph);
export function computeBundleDigest(bundle: Omit<WorkflowBundle, 'bundleDigest'>): string {
  const { bundleDigest: _digest, sourceMap: _map, ...rest } = bundle as WorkflowBundle;
  return computeCanonicalDigest(rest);
}
