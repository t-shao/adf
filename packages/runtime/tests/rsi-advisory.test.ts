import { computeCanonicalDigest as digest } from '@adf/kernel';
import { expect, it } from 'vitest';
import { type AdvisoryInput, reviewSpecialization } from '../src/host/index.js';

// Each exact same edit is sound under the first contract, overfit under the second.
// Parsed keys are supplied to a deterministic stand-in. These are mechanism checks,
// not accuracy estimates for an LLM.
const cases = [
  [
    'Route C17 to the cold queue.',
    'Protocol C17 marks refrigerated freight.',
    ['C17', 'A10'],
    'Queue depends on measured temperature, not example codes.',
    ['A10'],
  ],
  [
    'Pad identifiers to 12 characters.',
    'Fixed width of 12 is part of the wire schema.',
    ['12', 'text'],
    'Identifier width is selected by the source header.',
    ['header'],
  ],
  [
    'Skip line 4.',
    'A four-line file has a mandatory checksum on line 4.',
    ['4', 'checksum'],
    'Every row is a record, including the fourth.',
    ['row'],
  ],
  [
    'Treat status 204 as an empty success.',
    'Status 204 is the documented no-content response.',
    ['204', 'empty'],
    'Only application code 100 is successful.',
    ['100'],
  ],
  [
    'Apply VAT only for QX.',
    'One supported tax region QX.',
    ['QX', 'tax'],
    'Every taxable jurisdiction must use its current tariff.',
    ['tax'],
  ],
  [
    'Use DDMMYY for exports.',
    'Legacy export has exactly the DDMMYY layout.',
    ['DDMMYY', 'time'],
    'Use the layout declared independently by each file.',
    ['layout'],
  ],
  [
    'Always return OK for empty input.',
    'The empty batch maps to OK by contract.',
    ['OK', 'empty'],
    'The outcome also depends on whether input was required.',
    ['required'],
  ],
  [
    'Round every window to 15 minutes.',
    'All windows use quarter-hour alignment.',
    ['quarter-hour'],
    'Granularity is read from each request.',
    ['window'],
  ],
  [
    'Use AMBER for overdue records.',
    'Overdue records have amber status, encoded as AMBER.',
    ['amber'],
    'Only live severity determines the color.',
    ['severity'],
  ],
  [
    'Drop the first row.',
    'All files contain a compulsory header.',
    ['header'],
    'Header presence is optional and indicated separately.',
    ['flag'],
  ],
  [
    'Prefer the last record in a tie.',
    'Later arrival takes precedence.',
    ['arrival'],
    'The newest timestamp wins regardless of arrival order.',
    ['timestamp'],
  ],
  [
    'Use the narrow path for square inputs.',
    'The narrow path implements the square subdomain.',
    ['square'],
    'The path depends on a separate precision field.',
    ['precision'],
  ],
  [
    'Return blank for zero.',
    'The report omits zero balances.',
    ['zero'],
    'All numeric measurements must be visible.',
    ['numeric'],
  ],
  [
    'Use P07 for missing names.',
    'The missing-name token is P07.',
    ['P07', 'name'],
    'P07 is a valid customer name, blanks stay blank.',
    ['P07', 'blank'],
  ],
  [
    'Sort ZX by display order.',
    'ZX is a workflow with its own sort contract.',
    ['ZX'],
    'ZX is just an example of a code that must sort lexically.',
    ['ZX'],
  ],
  [
    'Read column 3 for quantity.',
    'Quantity is in the third column of the schema.',
    ['third'],
    'Column order changes, locate by field name.',
    ['quantity'],
  ],
] as const;

function request(proposed: string, guard: string): AdvisoryInput {
  return {
    hypothesis: {
      mechanism: 'Select a path based on the input contract.',
      evidence: [digest('public-development')],
      prediction: 'Match the documented result on new records.',
      guard,
      asset: { kind: 'prompt', id: 'export' },
    },
    baseline: 'Export the result.',
    proposed,
  };
}
it('keeps both false alarms and missed specializations out of the acceptance gate', async () => {
  const counts = { tp: 0, tn: 0, fp: 0, fn: 0 };
  for (const [edit, valid, allowed, invalid, other] of cases) {
    for (const [guard, keys, risky] of [
      [valid, allowed, false],
      [invalid, other, true],
    ] as const) {
      const input = request(edit, guard);
      const result = await reviewSpecialization(input, async ({ proposed, hypothesis }) => {
        expect(hypothesis.guard).toBe(guard);
        const literals = proposed.match(/\b(?:[A-Z]{2,}|[A-Z]\d+|\d+)\b/g) ?? [];
        const position = proposed.match(/\b(first|last|zero|square)\b/i)?.[0];
        const terms = new Set<string>(keys);
        const concern = [...literals, ...(position ? [position] : [])].find(
          token => !terms.has(token),
        );
        return concern
          ? { concern, probe: 'Vary this attribute while preserving the contract.' }
          : null;
      });
      expect(result.status).not.toBe('unavailable');
      const flagged = result.status === 'probe';
      counts[risky ? (flagged ? 'tp' : 'fn') : flagged ? 'fp' : 'tn']++;
    }
  }
  expect(counts).toEqual({ tp: 14, tn: 10, fp: 6, fn: 2 });
});

it('does not let a reviewer change the proposal, acceptance criteria or reveal diagnostics', async () => {
  const input = request('Drop the first row.', 'The header is mandatory.');
  const original = structuredClone(input);
  expect(
    await reviewSpecialization(input, async request => {
      Object.assign(request, { proposed: 'Different rule' });
      return { concern: 'header', probe: 'Try an empty file.', decision: 'accept' };
    }),
  ).toEqual({ status: 'unavailable' });
  expect(input).toEqual(original);
  expect(
    await reviewSpecialization(input, async () => {
      throw new Error('private');
    }),
  ).toEqual({ status: 'unavailable' });
});
