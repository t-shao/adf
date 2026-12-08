/**
 * Golden digests independently calculated using Python hashlib.sha256 on the
 * literal canonical UTF-8 strings. Non-BMP keys deliberately sort by UTF-16,
 * not by Unicode code point, and numeric keys must sort lexicographically.
 */
export const digestVectors: readonly { value: unknown; canonical: string; sha256: string }[] = [
  {
    value: null,
    canonical: 'null',
    sha256: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
  },
  {
    value: true,
    canonical: 'true',
    sha256: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
  },
  {
    value: -0,
    canonical: '0',
    sha256: '5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9',
  },
  {
    value: 'abc',
    canonical: '"abc"',
    sha256: '6cc43f858fbb763301637b5af970e2a46b46f461f27e5a0f41e009c59b827b25',
  },
  {
    value: {},
    canonical: '{}',
    sha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  },
  {
    value: [],
    canonical: '[]',
    sha256: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  },
  {
    value: { '\uffff': 2, 𐀀: 1, b: [-0, '雪😀', true], a: { z: 2, a: 1, omit: undefined } },
    canonical: '{"a":{"a":1,"z":2},"b":[0,"雪😀",true],"𐀀":1,"\uffff":2}',
    sha256: 'b83e1a28f900ae8df795564bfd8f30b79959accf4d278ed0eaafbe3727e9c331',
  },
  {
    value: { 2: 2, 10: 10, '01': 1, nested: { sourceMap: 'inner', bundleDigest: 'inner' } },
    canonical: '{"01":1,"10":10,"2":2,"nested":{"bundleDigest":"inner","sourceMap":"inner"}}',
    sha256: 'caccf9c8e9d3cee331358943bd4fcca1a588932399d3d32ac1f129029166e299',
  },
  {
    value: '\ud800',
    canonical: '"\\ud800"',
    sha256: '8c0c59dd0d275aadcd462a5fe12eb352cbdfeaf961eae4f85a4660521df7d2f5',
  },
  {
    value: 'x'.repeat(1000),
    canonical: `"${'x'.repeat(1000)}"`,
    sha256: 'fa0831df6ae1d266cfba38a70a6774843977f9f70bd53b12ac2d5d70eb1c5404',
  },
  {
    value: [1e30, 1e-7, 1e-6, 1.2345, -42],
    canonical: '[1e+30,1e-7,0.000001,1.2345,-42]',
    sha256: 'a7b62643b919c0012459e1231090da0732d7c77630cde06ad8bf59cf082869b8',
  },
];
