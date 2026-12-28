import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BlobStore,
  MemoryHost,
  type ProjectMemory,
  type RsiRequest,
  type StudyCase,
  type StudySplit,
  withMemory,
} from '../src/host/index.js';
import { syntheticHoldout, syntheticPair } from './fixtures/rsi.js';

const topics = ['stock'];
const original = 'Export the SKU.';
const target = {
  workflow: 'sku-export',
  role: 'export',
  contractDigest: digest(['sku-export', 'v1', 'case-sensitive']),
  node: withMemory(
    {
      kind: 'exec',
      runner: { id: 'codex', version: 1 },
      inputs: {},
      outputs: {},
      outcomes: ['ok'],
      config: {
        sandbox: 'workspace-write',
        promptRef: {
          kind: 'prompt',
          id: 'stock',
          version: 1,
          digest: createHash('sha256').update(original).digest('hex'),
        },
      },
    } satisfies ExecStepNode,
    { topics },
  ),
};
const owner = { owner: 'synthetic', reason: 'Checked the frozen rule, guards and ablation.' };
const holdouts = [syntheticHoldout('barcode'), syntheticHoldout('serial')];
const sample = (
  family: string,
  taskDigest = digest(family),
  sourceDigest = digest(['source', family]),
): StudyCase => ({ taskDigest, sourceDigest, family });
const split: StudySplit = {
  development: [sample('stock')],
  selection: [sample('lot')],
  final: holdouts.map(test =>
    sample('identifier', test.taskDigest, digest(['input', test.taskDigest])),
  ),
};
const failure = {
  workflow: target.workflow,
  role: target.role,
  contractDigest: target.contractDigest,
  topics,
  partition: 'development' as const,
  runId: 'dev',
  summary: 'SKU prefix lost',
  fact: 'Leading zeros are part of the identifier.',
  reportDigest: digest('development'),
  taskDigest: split.development[0]!.taskDigest,
  sourceDigest: split.development[0]!.sourceDigest,
};
let project: ProjectMemory;
let directory: string;
let evidence: string;
const open = () => MemoryHost.open({ project: 'warehouse', directory, topics });
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'adf-study-'));
  project = open();
  evidence = await project.observe(failure);
});
afterEach(() => {
  project.close();
  rmSync(directory, { recursive: true, force: true });
});
function request() {
  return {
    target,
    topics,
    basis: 'observations',
    original,
    split,
    holdouts,
    summary: 'Preserve identifier formatting',
    change: { kind: 'prompt', text: `${original} Treat identifiers as strings.` },
    hypothesis: {
      mechanism: 'Numeric conversion strips leading zeros.',
      evidence: [evidence],
      prediction: 'Exact-match improves on prefixed identifiers.',
      guard: 'Unprefixed and empty fields stay unchanged.',
      asset: { kind: 'prompt', id: 'stock' },
    },
  } as const satisfies RsiRequest;
}

it('requires a single scoped hypothesis and immutable evidence, gates and permissions', () => {
  const { rsi } = project;
  const input = request();
  const { hypothesis, split: _split, ...legacy } = input;
  expect(() => rsi.propose(legacy)).toThrow(/hypothesis/);
  for (const invalid of [
    { ...hypothesis, mechanism: '' },
    { ...hypothesis, evidence: [digest('unknown')] },
    { ...hypothesis, guard: '' },
    { ...hypothesis, prediction: '' },
    { ...hypothesis, asset: { kind: 'prompt' as const, id: 'different' } },
    { ...hypothesis, secondMechanism: 'Change delimiters' },
    { ...hypothesis, gate: { minImprovement: 0 } },
  ])
    expect(() => rsi.propose({ ...input, hypothesis: invalid })).toThrow();
  expect(() => rsi.propose({ ...input, original: 'different' })).toThrow(/original/);
  const change = { ...input.change, sandbox: 'off' };
  expect(() => rsi.propose({ ...input, change })).toThrow();
  const large = { ...input.change, text: original + '字'.repeat(683) };
  expect(() => rsi.propose({ ...input, change: large })).toThrow(/2048/);
  const preview = rsi.preview(input, holdouts);
  if (!preview.eligible) throw new Error(preview.reason);
  const changedGate = { ...holdouts[0]!, gate: { ...holdouts[0]!.gate, minImprovement: 0.1 } };
  expect(() =>
    rsi.propose(
      { ...input, holdouts: [changedGate, holdouts[1]!] },
      { preview: preview.token, planId: digest('review') },
    ),
  ).toThrow(/Stale/);
  const changed = { ...input, hypothesis: { ...hypothesis, guard: 'Weakened guard' } };
  expect(() => rsi.propose(changed, { preview: preview.token, planId: digest('review') })).toThrow(
    /Stale/,
  );
  const draft = rsi.propose(input);
  expect(draft.editBytes).toBe(Buffer.byteLength(' Treat identifiers as strings.'));
  const node = rsi.variants(target, draft.id).proposed.node;
  expect(node).toEqual({
    ...target.node,
    config: { ...target.node.config, promptRef: node.config.promptRef },
  });
  expect(() => rsi.variants({ ...target, contractDigest: digest('new spec') }, draft.id)).toThrow();
});

it('keeps a Skill and references atomic and tests hidden extra behavior with a fixed guard', async () => {
  const input = request();
  const path = 'references/identifier.md';
  const change = {
    kind: 'skill' as const,
    id: 'stock-text',
    text: 'Use the identifier rule for SKU.',
    references: { [path]: 'Do not coerce identifiers to numbers.' },
  };
  const hypothesis = {
    ...input.hypothesis,
    asset: { kind: 'skill' as const, id: change.id, references: [path] },
    coordination:
      'Main selects the rule. The reference defines the conversion. Removing either fails.',
  };
  const { rsi } = project;
  expect(() =>
    rsi.propose({ ...input, change, hypothesis: { ...hypothesis, coordination: '' } }),
  ).toThrow(/coordination/);
  const extra = {
    ...change,
    references: { ...change.references, 'references/other.md': 'Rewrite dates' },
  };
  expect(() => rsi.propose({ ...input, change: extra, hypothesis })).toThrow(/asset/);
  // Synthetic interpreter for the two text controls. The evaluator is constant.
  const transfer = (instructions: string) => {
    const exact =
      instructions.includes(change.text) && instructions.includes(change.references[path]);
    const output = {
      sku: exact ? '001' : String(Number('001')),
      date: instructions.includes('reformat dates') ? '2026-02-03' : '03/02/2026',
    };
    return [output.sku === '001', output.date === '03/02/2026'];
  };
  const draft = rsi.propose({ ...input, change, hypothesis });
  const combined = draft.assets[0]!.text;
  expect([
    transfer(''),
    transfer(change.text),
    transfer(change.references[path]),
    transfer(combined),
  ]).toEqual([
    [false, true],
    [false, true],
    [false, true],
    [true, true],
  ]);
  expect(draft.assets).toHaveLength(1);
  expect(draft.assets[0]!.text).toContain(path);
  const pairs = await Promise.all(
    draft.tests.map(test =>
      rsi.runTrial(draft.id, test.taskDigest, async () => syntheticPair(test)),
    ),
  );
  const release = rsi.publish(rsi.review(draft.id, pairs).id, owner);
  expect(rsi.select(target, 'stable').texts).toEqual([draft.assets[0]!.text]);
  rsi.rollback(release.id, owner);
  expect(rsi.select(target, 'stable').texts).toEqual([]);
  const next = syntheticHoldout('fresh-guard');
  const mixed = rsi.propose({
    ...input,
    change: { ...change, text: `${change.text} Also reformat dates.` },
    hypothesis,
    split: { ...split, final: [sample('identifier', next.taskDigest)] },
    holdouts: [next],
  });
  const changed = transfer(mixed.assets[0]!.text);
  const measured = await rsi.runTrial(mixed.id, next.taskDigest, async () =>
    syntheticPair(mixed.tests[0]!, changed[0] ? 8 : 10, true, changed[1] ? 99 : 75),
  );
  const reject = rsi.review(mixed.id, [measured]);
  expect(reject.verdict).toBe('reject');
  expect(() => rsi.publish(reject.id, owner)).toThrow(/did not pass/);
});

it('persists family and source allocations and excludes all non-development samples from feedback', async () => {
  const { rsi } = project;
  expect(rsi.registerSplit(split)).toBe(digest(split));
  expect(rsi.registerSplit(split)).toBe(digest(split));
  const first = split.final[0]!;
  for (const replacement of [
    sample('stock', first.taskDigest),
    sample('lot', first.taskDigest),
    { ...first, sourceDigest: split.selection[0]!.sourceDigest },
    { ...first, taskDigest: split.development[0]!.sourceDigest },
    { ...first, taskDigest: split.development[0]!.taskDigest },
  ])
    expect(() => rsi.registerSplit({ ...split, final: [replacement] })).toThrow();
  expect(() => rsi.propose({ ...request(), holdouts: [...holdouts].reverse() })).toThrow(/roster/);
  expect(() =>
    rsi.registerSplit({
      ...split,
      development: [sample('stock', failure.taskDigest, digest('wrong'))],
    }),
  ).toThrow(/source/);
  project.close();
  project = open();
  expect(() =>
    project.rsi.registerSplit({
      ...split,
      selection: [sample('identifier', digest('new'))],
      final: [sample('new-final')],
    }),
  ).toThrow(/partition/);
  for (const item of [...split.selection, ...split.final]) {
    await expect(
      project.observe({ ...failure, runId: 'copy', taskDigest: item.taskDigest }),
    ).rejects.toThrow(/Reserved/);
    await expect(
      project.observe({
        ...failure,
        runId: 'copy',
        taskDigest: digest('copy'),
        sourceDigest: item.sourceDigest,
      }),
    ).rejects.toThrow(/Reserved/);
  }
  expect(project.rsi.developmentHistory({ ...target, topics })).toHaveLength(1);
});

it('excludes inputs exposed before any feedback and blocks a known final input before recall', async () => {
  const { rsi } = project;
  const blobs = new BlobStore(join(directory, 'run'));
  const identity = {
    runId: 'no-result',
    workflow: target.workflow,
    contractDigest: target.contractDigest,
    roles: { export: target.node },
  };
  const unreported = sample('incomplete');
  await project.freeze(
    { ...identity, taskDigest: unreported.taskDigest, sourceDigest: unreported.sourceDigest },
    blobs,
  );
  expect(() => rsi.registerSplit({ ...split, selection: [unreported] })).toThrow(/overlaps/);
  rsi.registerSplit(split);
  await expect(
    project.freeze({ ...identity, runId: 'held', taskDigest: split.final[0]!.taskDigest }, blobs),
  ).rejects.toThrow(/Reserved/);
});

it('remembers a frozen SDK task without feedback before its lineage arrives', async () => {
  const blobs = new BlobStore(join(directory, 'unfinished'));
  const delayed = sample('delayed');
  const identity = {
    runId: 'delayed',
    workflow: target.workflow,
    contractDigest: target.contractDigest,
    roles: { export: target.node },
    taskDigest: delayed.taskDigest,
  };
  await project.freeze(identity, blobs);
  project.close();
  project = open();
  expect(() => project.rsi.registerSplit({ ...split, selection: [delayed] })).toThrow(/overlaps/);
  project.rsi.registerSplit({ ...split, development: [...split.development, delayed] });
  await expect(
    project.freeze({ ...identity, sourceDigest: digest('wrong') }, blobs),
  ).rejects.toThrow(/source|lineage/);
  await project.freeze({ ...identity, sourceDigest: delayed.sourceDigest }, blobs);
  await project.freeze(identity, blobs);
  await expect(
    project.freeze({ ...identity, sourceDigest: digest('another') }, blobs),
  ).rejects.toThrow();
  expect(() =>
    project.rsi.registerSplit({ ...split, selection: [sample('alias', delayed.sourceDigest)] }),
  ).toThrow();
});

it('backfills the task in a pre-index frozen snapshot without an evaluation', async () => {
  const blobs = new BlobStore(join(directory, 'legacy'));
  const task = sample('unfinished-legacy');
  await project.freeze(
    {
      runId: 'legacy',
      workflow: target.workflow,
      roles: { export: target.node },
      taskDigest: task.taskDigest,
    },
    blobs,
  );
  project.close();
  const db = new DatabaseSync(join(directory, 'memory.sqlite'));
  try {
    // Recreate an old layout in this disposable fixture. Only the snapshot records this task.
    db.prepare('DELETE FROM feedback_inputs WHERE task=?').run(task.taskDigest);
    db.exec('DROP TABLE IF EXISTS rsi_samples');
  } finally {
    db.close();
  }
  project = open();
  expect(() => project.rsi.registerSplit({ ...split, selection: [task] })).toThrow(/overlaps/);
});

it('locks one strict candidate before a second plan can preselect a different final cohort', () => {
  const input = request();
  const firstPlan = project.rsi.propose(input);
  const extra = syntheticHoldout('alternate');
  const other = {
    ...input,
    summary: 'Same candidate, different plan',
    holdouts: [extra],
    split: { ...split, final: [sample('alternate', extra.taskDigest)] },
  };
  const concurrent = open();
  try {
    expect(concurrent.rsi.propose(input).id).toBe(firstPlan.id);
    expect(() => concurrent.rsi.propose(other)).toThrow(/reserved/);
    expect(concurrent.rsi.available(digest('fresh'), [extra.taskDigest])).toBe(true);
    expect(concurrent.rsi.timeline(target)).toHaveLength(1);
    expect(
      concurrent.rsi.propose({
        ...other,
        change: { kind: 'prompt', text: 'Copy identifiers verbatim.' },
      }).id,
    ).not.toBe(firstPlan.id);
  } finally {
    concurrent.close();
  }
});

it('keeps pre-upgrade duplicate cohorts visible but stops dispatch and publication', async () => {
  const { rsi } = project;
  const first = rsi.propose(request());
  // Reconstruct the two valid event bodies produced by an earlier version without a lock.
  const db = new DatabaseSync(join(directory, 'memory.sqlite'));
  try {
    db.prepare('CREATE TEMP TABLE prior AS SELECT * FROM rsi_events WHERE id=?').run(first.id);
    db.prepare('DELETE FROM rsi_events WHERE id=?').run(first.id);
    const alt = syntheticHoldout('other');
    const second = rsi.propose({
      ...request(),
      holdouts: [alt],
      split: { ...split, final: [sample('third', alt.taskDigest)] },
    });
    const pair = await rsi.runTrial(second.id, alt.taskDigest, async () =>
      syntheticPair(second.tests[0]!),
    );
    const review = rsi.review(second.id, [pair]);
    expect(review.verdict).toBe('requires_owner_review');
    db.exec('INSERT INTO rsi_events SELECT 0,id,target,kind,at,body FROM prior');
    const dispatch = vi.fn(async () => syntheticPair(first.tests[0]!));
    await expect(rsi.runTrial(first.id, first.tests[0]!.taskDigest, dispatch)).rejects.toThrow(
      /reserved/,
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(() => rsi.publish(review.id, owner)).toThrow(/reserved/);
    expect(rsi.timeline(target).map(item => item.kind)).toEqual(['review', 'proposal', 'proposal']);
  } finally {
    db.close();
  }
});

it('reserves atomically, recovers receipts without another dispatch, and never recycles on rollback', async () => {
  const input = request();
  const initial = project.rsi.preview(input, holdouts);
  if (!initial.eligible) throw new Error(initial.reason);
  const reservation = { preview: initial.token, planId: digest('fixed') };
  const draft = project.rsi.propose(input, reservation);
  const progress = () =>
    project.rsi.timeline(target).find(item => item.kind === 'proposal')!.progress;
  expect(progress().map(item => item.state)).toEqual(['reserved', 'reserved']);
  const [left, right] = draft.tests;
  const first = syntheticPair(left!);
  const second = syntheticPair(right!);
  expect(() => project.rsi.review(draft.id, [first, second])).toThrow(/receipt/);
  const concurrent = open();
  try {
    expect(concurrent.rsi.propose(input, reservation)).toEqual(draft);
    expect(() =>
      concurrent.rsi.propose(input, { ...reservation, planId: digest('renamed') }),
    ).toThrow(/reserved/);
    const run = vi.fn(async () => first);
    const pending = project.rsi.runTrial(draft.id, left!.taskDigest, run);
    await expect(concurrent.rsi.runTrial(draft.id, left!.taskDigest, run)).rejects.toThrow(
      /dispatched/,
    );
    await pending;
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    concurrent.close();
  }
  const interrupted = vi.fn(async () => {
    throw new Error('lost acknowledgement');
  });
  await expect(project.rsi.runTrial(draft.id, right!.taskDigest, interrupted)).rejects.toThrow(
    /lost/,
  );
  project.close();
  project = open();
  const { rsi } = project;
  expect(rsi.registerSplit(split)).toBe(digest(split));
  expect(() => rsi.registerSplit({ ...split, final: [...split.final].reverse() })).toThrow(
    /reserved/,
  );
  expect(progress().map(item => item.state)).toEqual(['received', 'claimed']);
  expect(JSON.stringify(progress())).not.toContain('candidatePointer');
  expect(await rsi.runTrial(draft.id, left!.taskDigest, interrupted)).toEqual(first);
  await expect(rsi.runTrial(draft.id, right!.taskDigest, interrupted)).rejects.toThrow(
    /dispatched/,
  );
  await expect(
    rsi.runTrial(draft.id, right!.taskDigest, interrupted, async () => first),
  ).rejects.toThrow();
  expect(await rsi.runTrial(draft.id, right!.taskDigest, interrupted, async () => second)).toEqual(
    second,
  );
  expect(interrupted).toHaveBeenCalledTimes(1);
  expect(() => rsi.review(draft.id, [first, syntheticPair(right!, 9)])).toThrow(/receipt/);
  const review = rsi.review(draft.id, [first, second]);
  expect(progress()).toEqual(
    review.results.map((item, index) => ({
      taskDigest: draft.tests[index]!.taskDigest,
      state: 'reviewed',
      proof: item.proof,
    })),
  );
  expect(rsi.review(draft.id, [first, second])).toEqual(review);
  await expect(rsi.runTrial(draft.id, right!.taskDigest, interrupted)).rejects.toThrow(
    /final review/,
  );
  rsi.rollback(rsi.publish(review.id, owner).id, owner);
  expect(rsi.registerSplit(split)).toBe(digest(split));
  expect(() => rsi.propose(input)).toThrow(/reserved/);
  const fresh = syntheticHoldout('unspent');
  const alternate = syntheticHoldout('renamed');
  const reuser = {
    ...input,
    holdouts: [fresh, alternate],
    split: {
      ...split,
      final: [
        sample('identifier', fresh.taskDigest, digest('fresh-root')),
        sample('identifier', alternate.taskDigest, split.final[1]!.sourceDigest),
      ],
    },
  };
  expect(rsi.available(digest('another'), [split.final[1]!.sourceDigest])).toBe(false);
  expect(() => rsi.propose(reuser)).toThrow(/reserved/);
  expect(rsi.history(target).filter(item => item.kind === 'proposal')).toHaveLength(1);
  expect(rsi.available(digest('another'), [fresh.taskDigest])).toBe(true);
  const db = new DatabaseSync(join(directory, 'memory.sqlite'), { readOnly: true });
  try {
    expect(
      db.prepare('SELECT count(*) AS total FROM rsi_samples WHERE receipt IS NOT NULL').get()
        ?.total,
    ).toBe(0);
  } finally {
    db.close();
  }
});
