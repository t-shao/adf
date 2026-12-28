import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { BlobStore, MemoryHost, MemoryRun, withMemory } from '@adf/runtime/host';
import { expect, it, onTestFinished } from 'vitest';
import { prepareShadowReplay, type ShadowHost, type ShadowWindow } from './fixtures/shadow.js';

const topics = ['stock'];
const role = 'export';
const target = {
  role,
  workflow: 'records',
  node: withMemory(
    {
      kind: 'exec',
      runner: { id: 'codex', version: 1 },
      inputs: {},
      outputs: {},
      outcomes: ['ok'],
      config: {},
    },
    { topics },
  ),
};
const textDigest = (text: string) => createHash('sha256').update(text).digest('hex');
function sample(family: string, input: string) {
  return { family, taskDigest: textDigest(input), sourceDigest: digest(['root', input]) };
}
function skill(text: string) {
  return { kind: 'skill' as const, id: 'format', text };
}

async function fixture(sizes = [100, ...Array<number>(11).fill(10)]) {
  const directory = mkdtempSync(join(tmpdir(), 'adf-shadow-test-'));
  const owner = { directory, project: 'test', topics };
  const project = MemoryHost.open(owner);
  onTestFinished(() => {
    project.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const blobs = new BlobStore(directory);
  const scope = { workflow: target.workflow, role, topics };
  await project.observe({
    ...scope,
    partition: 'development',
    runId: 'dev',
    reportDigest: digest('result'),
    summary: 'Observed identifiers',
    fact: 'Development rule',
    taskDigest: textDigest('DEV'),
  });
  const declaration = { workflow: target.workflow, roles: { [role]: target.node }, runId: 'read' };
  const writable = await project.freeze(declaration, blobs);
  const memory = new MemoryRun(owner, declaration, writable.manifest, blobs);
  const selection = [];
  const expected = new Map<string, string>();
  const requests = [];
  for (const [family, count] of sizes.entries()) {
    const external = family < 8 ? 'web' : 'manual';
    for (let index = 0; index < count; index++) {
      const label =
        external === 'web' ? (index % 10 < 2 ? 'sku' : 'SKU') : index % 10 < 6 ? 'Sku' : 'SKU';
      const input = `${label}-${family}-${index}`;
      const row = sample(`family-${family}`, input);
      selection.push(row);
      requests.push({ input, external, soloMs: 10 });
      expected.set(row.taskDigest, external === 'web' ? input.toUpperCase() : input);
    }
  }
  const split = {
    development: [sample('development', 'DEV')],
    selection,
    final: [sample('sealed', 'FINAL')],
  };
  const plan = {
    profile: 'records',
    role,
    revision: digest('fixed-text-oracle-v1'),
    change: skill('web'),
    split,
  };
  const window = {
    requests,
    deadlineMs: 12,
    mode: { kind: 'fixed' as const, baseline: skill('base'), memory: requests.map(() => memory) },
  };
  const host: ShadowHost = {
    decide({ asset, input, external }) {
      const convert = asset.text === 'broad' || (asset.text === 'web' && external === 'web');
      return { output: convert ? input.toUpperCase() : input, ms: 10 };
    },
    grade(task, output) {
      return { passed: output === expected.get(task) };
    },
  };
  const prepare = (owner: ShadowHost = host, options: ShadowWindow = window) =>
    prepareShadowReplay(project.rsi, blobs, plan, options, owner);
  return { plan, host, window, prepare, blobs, project, scope, writable };
}

it('seals all requests before dispatch, mirrors A and balances order, with equal family weights', async () => {
  const { prepare, host, blobs, plan, window, project, scope } = await fixture();
  const actions: string[] = [];
  const reads: string[] = [];
  const pinned = {
    ...host,
    decide(request: Parameters<ShadowHost['decide']>[0]) {
      actions.push(request.asset.text);
      reads.push(request.memory.recall('M1') ?? '');
      return host.decide(request);
    },
  };
  const replay = await prepare(pinned);
  const manifest = JSON.parse(blobs.read(replay.id).toString());
  expect(manifest.roster).toHaveLength(210);
  expect(actions).toHaveLength(0);
  expect(JSON.stringify(manifest)).not.toContain(plan.split.final[0]!.taskDigest);
  expect(JSON.stringify(manifest)).not.toContain('sku-0-0');
  plan.change.text = 'broad';
  const first = window.requests[0]!;
  first.external = 'manual';
  pinned.grade = () => ({ passed: false });
  const good = await replay.run();
  expect(good.status).toBe('inspect');
  expect(good.gain).toBeCloseTo(0.133333);
  expect(actions.slice(0, 6)).toEqual(['base', 'base', 'web', 'web', 'base', 'base']);
  expect(reads).toHaveLength(630);
  expect(reads.every(value => value.includes('Development rule'))).toBe(true);
  expect(
    good.rows.every(row => row.memoryDigest === window.mode.memory[0]!.manifest.snapshots[role]),
  ).toBe(true);
  expect(good.rows.filter(row => row.first === 'baseline')).toHaveLength(105);
  await expect(replay.run()).rejects.toThrow(/already dispatched/);
  first.external = 'web';
  const other = await prepare();
  expect(other.id).not.toEqual(replay.id);
  const broad = await other.run();
  expect(broad.status).toBe('reject');
  const micro = broad.families.reduce((sum, row) => sum + row.wins - row.losses, 0) / broad.count;
  expect(micro).toBeCloseTo(10 / 210);
  expect(broad.gain).toBeCloseTo(-0.066667);
  expect(project.rsi.developmentHistory(scope)).toHaveLength(1);
  expect(project.rsi.timeline(target)).toEqual([]);
});

it('rejects targeted slices, crossed lineage, reordered inputs, mutable memory and unplanned write intents', async () => {
  const { window, prepare, plan, host, writable } = await fixture([1, 2, 1]);
  const requests = window.requests;
  await expect(prepare(host, { ...window, requests: requests.slice(1) })).rejects.toThrow(
    /selection window/,
  );
  await expect(prepare(host, { ...window, requests: [...requests].reverse() })).rejects.toThrow(
    /registered input/,
  );
  const first = plan.split.selection[0]!;
  const family = first.family;
  first.family = 'sealed';
  await expect(prepare()).rejects.toThrow(/partitions/);
  first.family = family;
  const memory = window.mode.memory;
  await expect(
    prepare(host, { ...window, mode: { ...window.mode, memory: [writable, ...memory.slice(1)] } }),
  ).rejects.toThrow(/read-only/);
  const result = await (
    await prepare({ ...host, decide: () => ({ output: 'data', ms: 10, write: 'send' }) })
  ).run();
  expect(result).toMatchObject({ status: 'incomplete', count: 4, missing: 4, gain: null });
  expect(result.rows.filter(row => row.first === 'proposed')).toHaveLength(2);
});

it('retains selective timeouts, dropped requests and interference instead of ranking survivors', async () => {
  const { prepare, host, plan } = await fixture();
  plan.change.text = 'broad';
  const timed = await (
    await prepare({
      ...host,
      decide(request) {
        const output = host.decide(request)!;
        return request.asset.text === 'broad' && request.input.startsWith('Sku')
          ? { ...output, ms: 13 }
          : output;
      },
    })
  ).run();
  expect(timed).toMatchObject({
    status: 'incomplete',
    timeouts: 24,
    missing: 24,
    count: 210,
    gain: null,
  });
  expect(timed.families.every(item => item.losses === 0)).toBe(true);
  plan.change.text = 'web';
  let sent = 0;
  const dropped = await (
    await prepare({
      ...host,
      decide(request) {
        if (request.asset.text === 'web' && ++sent > 160) return;
        return host.decide(request);
      },
    })
  ).run();
  expect(dropped).toMatchObject({
    status: 'incomplete',
    missing: 50,
    timeouts: 0,
    count: 210,
    gain: null,
  });
  let calls = 0;
  const disturbed = await (
    await prepare({
      ...host,
      decide(request) {
        const answer = host.decide(request)!;
        return ++calls === 4 ? { ...answer, ms: 11 } : answer;
      },
    })
  ).run();
  // Fourth call is candidate on BA, then AA is stable. Verify candidate cost separately.
  expect(disturbed.status).toBe('inspect');
  for (const change of [{ ms: 11 }, { output: 'changed' }]) {
    calls = 0;
    const test = await prepare({
      ...host,
      decide(request) {
        const answer = host.decide(request)!;
        return ++calls === 2 ? { ...answer, ...change } : answer;
      },
    });
    const result = await test.run();
    expect(result).toMatchObject({ status: 'interference', count: 210, missing: 209, gain: null });
    expect(calls).toBe(3);
    expect(result.rows[209]!.baseline.status).toBe('skipped');
  }
  const slow = await (
    await prepare({
      ...host,
      decide(request) {
        return { ...host.decide(request)!, ms: request.asset.text === 'web' ? 11.5 : 10 };
      },
    })
  ).run();
  expect(slow.status).toBe('reject');
  expect(slow.families[0]!.slowdown).toBeCloseTo(1.15);
  const critical = await (
    await prepare({
      ...host,
      grade(task, output) {
        return { ...host.grade(task, output), critical: output === 'SKU-0-0' };
      },
    })
  ).run();
  expect(critical.status).toBe('reject');
});

it('withholds the ranking when both A runs drift from the unmirrored reference', async () => {
  const { prepare, host } = await fixture([1]);
  const replay = await prepare({
    ...host,
    decide(request) {
      return { ...host.decide(request)!, ms: 11 };
    },
  });
  expect(await replay.run()).toMatchObject({
    status: 'interference',
    count: 1,
    missing: 0,
    gain: null,
  });
});

it('compares the spread of all three controls, even when both are within 5% of solo', async () => {
  const { prepare, host, window } = await fixture([1]);
  window.requests[0]!.soloMs = 100;
  window.deadlineMs = 120;
  const times = [96, 104, 100];
  const replay = await prepare({
    ...host,
    decide(request) {
      return { ...host.decide(request)!, ms: times.shift()! };
    },
  });
  expect(await replay.run()).toMatchObject({ status: 'interference', gain: null });
});

it('learns in independent Memory projects from the same ordered inputs and seed', async () => {
  const { window, project, scope } = await fixture([4]);
  const directory = mkdtempSync(join(tmpdir(), 'adf-lessons-'));
  const lessons = ['unchanged-format', 'learned-format'];
  const arms = lessons.map(fact => {
    const path = join(directory, fact);
    return {
      fact,
      owner: MemoryHost.open({ project: 'shadow', directory: path, topics }),
      blobs: new BlobStore(path),
    };
  });
  onTestFinished(() => {
    for (const arm of arms) arm.owner.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const { owner } of arms)
    await owner.observe({
      ...scope,
      partition: 'development',
      runId: 'seed',
      fact: 'Shared starting point',
      summary: 'initial',
      reportDigest: digest('seed'),
    });
  let wins = 0;
  for (const [index, { input }] of window.requests.entries()) {
    const taskDigest = textDigest(input);
    const snapshots = await Promise.all(
      arms.map(({ owner, blobs }) =>
        owner.freeze(
          {
            workflow: target.workflow,
            roles: { [role]: target.node },
            runId: taskDigest,
            taskDigest,
          },
          blobs,
        ),
      ),
    );
    const [left, right] = snapshots.map(item => item.manifest.snapshots[role]);
    expect(left === right).toBe(index === 0);
    // Finish both decisions before either side learns. The mirror is read-only.
    const views = snapshots.map(item => {
      const session = item.session(role, () => {});
      return session.ids.map(id => session.recall(id)).join(' ');
    });
    if (index === 0) expect(views.every(text => text.includes('Shared starting point'))).toBe(true);
    expect(views[0]).not.toContain('learned-format');
    expect(views[1]).not.toContain('unchanged-format');
    if (views[1]!.includes('learned-format')) wins++;
    for (const [side, item] of snapshots.entries())
      await item.observe(role, {
        fact: arms[side]!.fact,
        summary: 'synthetic',
        reportDigest: digest([taskDigest, views[side]]),
      });
  }
  expect(wins / window.requests.length).toBe(0.75);
  expect(project.rsi.developmentHistory(scope)).toHaveLength(1);
});
