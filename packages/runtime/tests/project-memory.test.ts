import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { context, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FeedbackLedger } from '../src/host/feedback/ledger.js';
import {
  type AsyncMemoryProvider,
  BlobStore,
  createHostCompiler,
  type MemoryEvent,
  MemoryHost,
  type MemoryObservation,
  type MemoryPolicy,
  type MemoryProvider,
  MemoryRun,
  type ProjectMemory,
  readMemoryActivity,
  readMemoryCatalog,
  recordMemoryActivity,
  withMemory,
} from '../src/host/index.js';
import { agentMemory } from '../src/host/memory/tool.js';

const agent: ExecStepNode = {
  kind: 'exec',
  runner: { id: 'codex', version: 1 },
  activationMode: 'explicit',
  inputs: {},
  config: {},
  outputs: {},
  outcomes: ['ok'],
};
const node = withMemory(agent, { topics: ['arm64', 'matrix'] });
const scope = { workflow: 'compiler-opt', role: 'generate', topics: ['matrix', 'arm64'] };
const evaluationSources = [
  {
    workflow: scope.workflow,
    role: scope.role,
    ports: ['candidate'],
    includeEvaluation: true as const,
  },
];
const first: MemoryObservation = {
  ...scope,
  partition: 'development',
  runId: 'first',
  reportDigest: digest('report-1'),
  summary: 'Validated unrolling',
  fact: 'Four partial sums passed 16 exactness checks.',
  taskDigest: digest('integer'),
};
const request = {
  workflow: scope.workflow,
  roles: { generate: node },
  runId: 'next',
  taskDigest: first.taskDigest!,
};
const provider = {
  id: 'test-provider',
  retain: vi.fn<MemoryProvider['retain']>(),
  recall: vi.fn<MemoryProvider['recall']>(),
};
let root: string;
let owner: MemoryPolicy;
let blobs: BlobStore;
const opened: ProjectMemory[] = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}
function open(policy = owner, remote?: MemoryProvider | AsyncMemoryProvider) {
  const project = MemoryHost.open(policy, remote);
  opened.push(project);
  return project;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'adf-feedback-'));
  owner = {
    project: 'example',
    directory: join(root, 'project'),
    topics: ['matrix', 'arm64', 'other'],
  };
  blobs = new BlobStore(join(root, 'run'));
  provider.retain.mockReset().mockResolvedValue(undefined);
  provider.recall.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  for (const project of opened.splice(0)) project.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('excludes every frozen development EvalSpec from holdouts without feedback', async () => {
  const project = open();
  const specs = [digest('first evaluator'), digest('second evaluator')];
  const input = { ...request, evalSpecDigests: [...specs, specs[0]!] };
  const frozen = await project.freeze(input, blobs);
  expect((await project.freeze(input, blobs)).manifest).toStrictEqual(frozen.manifest);
  expect(frozen.manifest).not.toHaveProperty('evalSpecDigests');
  expect(frozen.status().generate?.entries).toBe(0);
  await expect(
    project.freeze({ ...input, evalSpecDigests: [digest('unused'), 'invalid'] }, blobs),
  ).rejects.toThrow(/Invalid memory run/);
  const ledger = new FeedbackLedger(owner, true);
  try {
    for (const spec of specs) expect(ledger.overlaps([digest('fresh task')], [spec])).toBe(true);
    expect(ledger.overlaps([digest('fresh task')], [digest('unused')])).toBe(false);
  } finally {
    ledger.close();
  }
});

it('inherits a catalog without re-querying, isolates feedback and refuses a retracted source on new branches', async () => {
  const project = open({ ...owner, allowExport: true }, provider);
  const id = await project.observe(first);
  const source = await project.freeze(request, blobs);
  const hits = provider.recall.mock.calls.length;
  await project.observe({ ...first, runId: 'newer' });
  const destination = new BlobStore(join(root, 'child-run'));
  const child = { ...request, runId: 'child' };
  const cloned = await project.inherit(child, source.manifest, destination);
  expect(cloned.manifest).toEqual({ ...source.manifest, runId: 'child' });
  expect(cloned.preview('generate')).toEqual(source.preview('generate'));
  expect(provider.recall.mock.calls.length).toBe(hits);
  expect(readMemoryActivity(destination.dataDir, cloned.manifest).partial).toBe(true);
  const inherited = () => readMemoryActivity(destination.dataDir, cloned.manifest, 'inherited');
  expect(inherited()).toMatchObject({
    partial: false,
    roles: { generate: { inherited: true, reads: 0, feedback: 0 } },
  });
  expect(inherited().roles.generate?.selection).toBeUndefined();
  appendFileSync(join(destination.dataDir, 'memory-recall.jsonl'), '{"incomplete":');
  expect(inherited().partial).toBe(true);
  await cloned.observe('generate', {
    reportDigest: digest('child-report'),
    fact: 'Verified new candidate.',
    summary: 'New result',
  });
  expect(
    project.exportDevelopment(scope).documents.some(entry => entry.document.runId === 'child'),
  ).toBe(true);
  await expect(
    project.inherit(
      { ...request, runId: 'other', taskDigest: digest('changed') },
      source.manifest,
      destination,
    ),
  ).rejects.toThrow();
  project.retract(id, 'Inaccurate result');
  await expect(
    project.inherit({ ...request, runId: 'third' }, source.manifest, destination),
  ).rejects.toThrow(/withdrawn/);
  expect(project.resume(child, cloned.manifest, destination).preview('generate')).toEqual(
    source.preview('generate'),
  );
});

it('uses a stable node grant, one immutable snapshot per run and private role-specific inputs', async () => {
  const store = open();
  const initial = await store.freeze(request, blobs);
  expect(initial.session('generate', vi.fn()).ids).toEqual([]);
  const id = await store.observe(first);
  await store.observe({ ...first, role: 'diagnose' });
  await store.observe({ ...first, workflow: 'bug-triage' });
  await store.observe({ ...first, runId: 'other', topics: ['other'] });
  expect((await open().freeze(request, blobs)).manifest).toEqual(initial.manifest);
  await expect(store.freeze({ ...request, taskDigest: digest('new') }, blobs)).rejects.toThrow(
    /conflict/,
  );
  const nextRequest = { ...request, runId: 'third' };
  const next = await store.freeze(nextRequest, blobs);
  const step = { key: 'request', node, role: 'generate', inputs: {} };
  const bound = next.bind(step);
  expect(bound.node).toBe(node);
  expect(bound.inputs.adfMemory?.digest).not.toBe(initial.bind(step).inputs.adfMemory?.digest);
  expect(() => next.bind(bound)).toThrow(/Unexpected/);
  expect(() => next.bind({ ...step, role: 'fix' })).toThrow(/Unauthorized/);
  const preview = JSON.parse(next.preview('generate'));
  expect(preview.entries).toHaveLength(1);
  expect(preview.entries[0].sources[0].id).toBe(id);
  expect(preview.catalog).toContain(first.summary);
  expect(preview.catalog).not.toContain(first.fact);
  expect(() => next.authorize('generate', [], node.config.memory)).toThrow();
  expect(() =>
    next.authorize(
      'generate',
      [{ consumerPort: 'adfMemory', ref: initial.bind(step).inputs.adfMemory! }],
      node.config.memory,
    ),
  ).toThrow();
  const detached = new MemoryRun(owner, nextRequest, next.manifest, blobs);
  expect(detached.readOnly).toBe(true);
  expect(detached.preview('generate')).toEqual(next.preview('generate'));
  const hash = next.manifest.snapshots.generate!;
  writeFileSync(join(blobs.dataDir, 'blobs', 'sha256', hash.slice(0, 2), hash), 'changed');
  expect(() => store.resume(nextRequest, next.manifest, blobs)).toThrow();
});

it('exposes only a read grant and rejects altered limits before opening the agent tool', async () => {
  const store = open();
  await store.observe(first);
  const run = await store.freeze(request, blobs);
  const role = 'generate';
  const ref = run.bind({ key: 'agent', role, node, inputs: {} }).inputs.adfMemory!;
  const inputs = [{ consumerPort: 'adfMemory', ref }];
  const memory = agentMemory(run, blobs.dataDir);
  expect(Object.keys(memory).sort()).toEqual(['authorize', 'start']);
  const plain = createHostCompiler(blobs, {}).registry;
  const disabled = createHostCompiler(blobs, {}, run).registry;
  const enabled = createHostCompiler(
    blobs,
    { codex: { executable: process.execPath } },
    run,
  ).registry;
  const other = { id: 'agy', version: 1 };
  expect(disabled.get(node.runner)).toBe(plain.get(node.runner));
  expect(enabled.get(node.runner)).not.toBe(plain.get(node.runner));
  expect(enabled.get(other)).toBe(plain.get(other));
  const grant = memory.authorize(role, inputs, node.config.memory);
  const limits = { ...grant.limits, recallCalls: grant.limits.recallCalls + 1 };
  await expect(
    memory.start(
      {
        plugin: node.runner,
        inputs,
        envelopeDigest: digest('changed'),
        payload: { config: node.config },
        toolPermissions: { memory: { role, digest: grant.digest, limits } },
      },
      'test',
    ),
  ).rejects.toThrow(/grant/);
  expect(() => withMemory({ ...agent, runner: other }, { topics: scope.topics })).toThrow(/runner/);
});

it('restores a writer only for the original project run, export destination and snapshot', async () => {
  const local = open();
  const frozen = await local.freeze(request, blobs);
  const remote = open({ ...owner, allowExport: true }, provider);
  expect(() => remote.resume(request, frozen.manifest, blobs)).toThrow(/binding/);
  const empty = open({ ...owner, directory: join(root, 'replacement') });
  expect(() => empty.resume(request, frozen.manifest, blobs)).toThrow(/Missing frozen/);
  await local.observe(first);
  const next = await local.freeze({ ...request, runId: 'another' }, blobs);
  const swapped = { ...frozen.manifest, snapshots: next.manifest.snapshots };
  expect(() => local.resume(request, swapped, blobs)).toThrow(/frozen run/);
  const restored = open().resume(request, frozen.manifest, blobs);
  expect(restored.preview('generate')).toBe(frozen.preview('generate'));
  expect(restored.readOnly).toBe(false);
  const external = { ...request, runId: 'external' };
  const pinned = await remote.freeze(external, blobs);
  const changed = open({ ...owner, allowExport: true }, { ...provider, id: 'other' });
  expect(() => changed.resume(external, pinned.manifest, blobs)).toThrow(/binding/);
  expect(provider.retain).not.toHaveBeenCalled();
  expect(provider.recall).not.toHaveBeenCalled();
});

it('reopens a live backup with withdrawals and frozen runs but refuses a newer writer', async () => {
  const project = open();
  const id = await project.observe(first);
  const pinned = await project.freeze(request, blobs);
  project.retract(id, 'withdrawn');
  await project.observe({ ...first, runId: 'replacement', fact: 'Corrected measurement' });
  const current = await project.freeze({ ...request, runId: 'current' }, blobs);
  const directory = join(root, 'backup');
  mkdirSync(directory, { mode: 0o700 });
  const source = new DatabaseSync(join(owner.directory, 'memory.sqlite'), { readOnly: true });
  try {
    await backup(source, join(directory, 'memory.sqlite'));
  } finally {
    source.close();
  }
  const later = { ...request, runId: 'after-backup' };
  const future = await project.freeze(later, blobs);
  const restored = open({ ...owner, directory });
  expect(restored.inspect(id).retired).toEqual({ reason: 'withdrawn' });
  expect(restored.exportDevelopment(scope)).toEqual(project.exportDevelopment(scope));
  const empty = new BlobStore(join(root, 'recovered'));
  for (const run of [pinned, current]) {
    const original = { ...request, runId: run.manifest.runId };
    expect((await restored.freeze(original, empty)).manifest).toEqual(run.manifest);
    expect(restored.resume(original, run.manifest, empty).preview('generate')).toBe(
      run.preview('generate'),
    );
  }
  expect(() => restored.resume(later, future.manifest, blobs)).toThrow(/Missing frozen/);
});

it('binds strategy evidence to the owner allowlist and excludes revoked sources on the next run', async () => {
  const policy = {
    ...owner,
    sources: evaluationSources,
    strategyMetrics: ['unroll', 'neon'],
    allowExport: true,
  };
  const project = open(policy, provider);
  const implementation = {
    candidateDigest: digest('candidate'),
    evalSpecDigest: digest('spec'),
    generatorEnvelopeDigest: digest('generator'),
    strategies: ['unroll', 'neon'],
  };
  const contractDigest = digest('registered workflow');
  const selection = { ...scope, contractDigest };
  const run = { ...request, contractDigest };
  const evidence = { ...first, contractDigest, implementation, attemptId: 'evaluation' };
  for (const strategyMetrics of [[], ['a', 'a'], ['free text'], ['adf.strategy.unroll']]) {
    expect(() => open({ ...owner, strategyMetrics })).toThrow(/strategy/);
  }
  const restricted = open({ ...policy, strategyMetrics: ['neon'] }, provider);
  await expect(restricted.observe(evidence)).rejects.toThrow(/strategy/);
  await expect(open().observe(evidence)).rejects.toThrow(/strategy/);
  const ungranted = open({ ...owner, strategyMetrics: policy.strategyMetrics });
  await expect(ungranted.observe(evidence)).rejects.toThrow(/strategy/);
  const portOnly = open({
    ...owner,
    sources: [{ workflow: scope.workflow, role: scope.role, ports: ['report'] }],
    strategyMetrics: policy.strategyMetrics,
    context: { includeStrategy: true, metrics: ['width'] },
  });
  await expect(portOnly.observe(evidence)).rejects.toThrow(/strategy/);
  expect(
    (await portOnly.freeze({ ...run, runId: 'port-only' }, blobs)).evaluationPolicy(scope.role),
  ).toStrictEqual({ context: undefined, strategyMetrics: undefined });
  await expect(project.observe({ ...first, contractDigest, implementation })).rejects.toThrow(
    /attribution/,
  );
  const measurement = {
    hardPassed: true,
    metric: 'speedup',
    direction: 'maximize' as const,
    value: Infinity,
  };
  await expect(
    project.observe({ ...evidence, implementation: { ...implementation, measurement } }),
  ).rejects.toThrow(/measurement/);
  for (const change of [
    { role: 'fix' },
    { workflow: 'bug-triage' },
    { implementation: { ...implementation, candidateDigest: 'missing' } },
    { implementation: { ...implementation, scratch: 'private' } },
    { implementation: { ...implementation, strategies: ['unroll', 'unroll'] } },
  ]) {
    await expect(project.observe({ ...evidence, ...change })).rejects.toThrow();
  }
  expect(provider.retain).not.toHaveBeenCalled();
  const id = await project.observe(evidence);
  const plain = await project.observe({
    ...first,
    contractDigest,
    runId: 'another',
    fact: 'plain result',
  });
  expect(project.exportDevelopment(selection).documents[1]).toMatchObject({
    id,
    document: { implementation: { ...implementation, strategies: ['neon', 'unroll'] } },
  });
  provider.recall.mockResolvedValue([
    { text: 'Use both.', sources: [id, plain], uncertainty: 'unknown' },
  ]);
  const original = await project.freeze(run, blobs);
  expect(original.preview('generate')).toContain('Use both.');
  expect(original.evaluationPolicy(scope.role).strategyMetrics).toEqual(['neon', 'unroll']);
  expect(() => restricted.resume(run, original.manifest, blobs)).toThrow(/manifest/);
  await expect(restricted.freeze(run, blobs)).rejects.toThrow(/binding/);
  const next = await restricted.freeze({ ...run, runId: 'restricted' }, blobs);
  expect(next.preview('generate')).not.toContain('Use both.');
  expect(next.preview('generate')).not.toContain(id);
  expect(next.preview('generate')).toContain(plain);
  expect(restricted.exportDevelopment(selection).documents.map(item => item.id)).toEqual([plain]);
  expect(
    open()
      .exportDevelopment(selection)
      .documents.map(item => item.id),
  ).toEqual([plain]);
  expect(original.preview('generate')).toContain(id);
  expect(ungranted.exportDevelopment(selection).documents.map(item => item.id)).toEqual([plain]);
  const revoked = await ungranted.freeze({ ...run, runId: 'revoked' }, blobs);
  expect(revoked.evaluationPolicy(scope.role).strategyMetrics).toBeUndefined();
  expect(revoked.preview(scope.role)).not.toContain(id);
  const other = await project.freeze(
    { ...run, runId: 'other-contract', contractDigest: digest('other workflow') },
    blobs,
  );
  expect(other.status().generate?.entries).toBe(0);
});

it('keeps a registered candidate-only archive on replay with newly projected sibling ports', () => {
  const ledger = new FeedbackLedger(owner);
  const input = { ...first, attemptId: 'verifier', manifestDigest: digest('manifest') };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const candidate = { attemptId: 'producer', port: 'candidate', digest: sha('candidate') };
  const original = { ...candidate, text: 'candidate' };
  const materials = [
    original,
    { attemptId: 'verifier', port: 'report', digest: sha('report'), text: 'report' },
  ];
  try {
    const saved = ledger.append(input, undefined, undefined, [original]);
    const entry = { input, materials, replay: { candidate } };
    expect(ledger.appendBatch([entry])).toStrictEqual([saved]);
    expect(
      ledger.appendBatch([
        {
          ...entry,
          input: { ...input, fact: `${input.fact} Objective size=3 (minimize).` },
          replay: { candidate, previousFact: input.fact },
        },
      ]),
    ).toStrictEqual([saved]);
    expect(ledger.materials(saved.id)).toStrictEqual([original]);
    expect(() => ledger.appendBatch([{ input, materials }])).toThrow(/Conflicting archive/);
    expect(() => ledger.appendBatch([{ ...entry, materials: materials.slice(1) }])).toThrow(
      /Conflicting archive/,
    );
    expect(() =>
      ledger.appendBatch([
        {
          ...entry,
          input: { ...input, manifestDigest: digest('other') },
        },
      ]),
    ).toThrow(/Conflicting feedback manifest/);
  } finally {
    ledger.close();
  }
});

it('deduplicates event replay, rejects changes, applies explicit corrections and retains original provenance', async () => {
  const project = open();
  const second = open();
  const [id, duplicate] = await Promise.all([project.observe(first), second.observe(first)]);
  expect(duplicate).toBe(id);
  await expect(project.observe({ ...first, fact: 'overwritten' })).rejects.toThrow(/Conflicting/);
  const run = await project.freeze(request, blobs);
  const correction = {
    runId: 'owner-review',
    reportDigest: digest('user'),
    summary: 'Correction',
    fact: 'Only valid for even widths.',
  };
  const holdout = { ...correction, partition: 'holdout' };
  await expect(project.correct(id, holdout)).rejects.toThrow(/scope/);
  await expect(run.observe('generate', holdout)).rejects.toThrow(/scope/);
  const otherProject = { ...correction, project: 'other' };
  await expect(project.correct(id, otherProject)).rejects.toThrow(/scope/);
  expect(project.exportDevelopment(scope).documents.map(item => item.id)).toEqual([id]);
  const replacement = await second.correct(id, correction);
  expect(project.inspect(id)).toMatchObject({
    document: { ...first, topics: first.topics.toSorted() },
    retired: { correction: replacement },
  });
  expect(await project.correct(id, correction)).toBe(replacement);
  const exported = project.exportDevelopment(scope);
  expect(exported.partition).toBe('development');
  expect(exported.evidenceRunIds).toEqual(['owner-review']);
  expect(exported.documents[0]?.document).toMatchObject({ kind: 'correction', supersedes: id });
  expect(exported.digest).toBe(digest(exported.documents));
  const next = await project.freeze({ ...request, runId: 'new' }, blobs);
  expect(next.preview('generate')).toContain(correction.fact);
  expect(next.preview('generate')).not.toContain(first.fact);
  project.retract(replacement, 'superseded');
  project.retract(replacement, 'superseded');
  expect(project.inspect(replacement).retired).toEqual({ reason: 'superseded' });
  expect(project.exportDevelopment(scope).documents).toEqual([]);
  expect(run.session('generate', vi.fn()).recall('M1')).toContain(first.fact);
  expect(
    (await project.freeze({ ...request, runId: 'last' }, blobs)).status().generate?.entries,
  ).toBe(0);
});

it('bounds the UTF-8 catalog and separate per-session Recall quotas and records response digests', async () => {
  const project = open({
    ...owner,
    limits: { entries: 2, catalogBytes: 600, recallBytes: 800, recallCalls: 3 },
  });
  for (const number of [1, 2, 3]) {
    await project.observe({
      ...first,
      runId: `run-${number}`,
      summary: `反馈 ${number}`,
      fact: '策略'.repeat(48) + number,
    });
  }
  const memory = await project.freeze(request, blobs);
  const { catalog, entries } = JSON.parse(memory.preview('generate'));
  expect(Buffer.byteLength(catalog)).toBeLessThanOrEqual(600);
  expect(catalog).toContain('反馈 3');
  expect(catalog).not.toContain('反馈 1');
  const log = vi.fn();
  const session = memory.session('generate', log);
  expect(session.ids).toEqual(['M1', 'M2']);
  expect(session.recall('../other')).toBeUndefined();
  expect(log).toHaveBeenLastCalledWith({ event: 'refused', reason: 'unknown_entry' });
  const detail = session.recall('M1')!;
  expect(JSON.parse(detail)).toEqual(entries[0]);
  expect(log).toHaveBeenLastCalledWith(
    expect.objectContaining({
      event: 'recall',
      response: digest(entries[0]),
      bytes: Buffer.byteLength(detail),
    }),
  );
  expect(session.recall('M2')).toBeUndefined();
  expect(log).toHaveBeenLastCalledWith({ event: 'refused', reason: 'byte_limit' });
  expect(memory.session('generate', log).recall('M2')).toBeTruthy();
  const limited = await open({ ...owner, limits: { recallCalls: 1 } }).freeze(
    { ...request, runId: 'limited' },
    blobs,
  );
  const one = limited.session('generate', log);
  expect(one.recall('M1')).toBeTruthy();
  expect(one.recall('M1')).toBeUndefined();
  expect(log).toHaveBeenLastCalledWith({ event: 'refused', reason: 'call_limit' });
});

it('reports selection, transfer and Recall separately without changing catalog identity or tracing text', async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  tracing.register();
  const events: MemoryEvent[] = [];
  const project = MemoryHost.open({ ...owner, allowExport: true }, provider, event => {
    events.push(event);
  });
  opened.push(project);
  try {
    const id = await project.observe(first);
    const remote = { sources: [id], text: 'sensitive suggestion', uncertainty: 'unknown' as const };
    provider.recall
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { ...remote, sources: [digest('foreign')] },
        { ...remote, text: '' },
      ])
      .mockResolvedValueOnce([remote])
      .mockRejectedValueOnce(new Error('sensitive failure'));
    const freeze = (runId: string) => project.freeze({ ...request, runId }, blobs);
    const empty = await freeze('empty');
    const filtered = await freeze('filtered');
    expect(empty.manifest.snapshots).toEqual(filtered.manifest.snapshots);
    const matched = await freeze('matched');
    expect(matched.status().generate).toMatchObject({
      suggestions: 1,
      entries: 1,
      retrieval: 'provider',
    });
    const logs = vi.fn();
    expect(matched.session('generate', logs).recall('M1')).toContain(remote.text);
    expect((await freeze('offline')).status().generate).toMatchObject({
      retrieval: 'fallback',
      suggestions: 0,
    });
    expect(project.retentionCounts()).toMatchObject({ completed: 1, unknown: 0 });
    project.retract(id, 'sensitive reason');
    expect(project.retentionCounts().completed).toBe(0);
    const selected = events.filter(item => item.event === 'selection');
    expect(selected.map(item => item.counts.returned)).toEqual([0, 2, 1, 0]);
    expect(selected[1]?.counts).toMatchObject({ unverified: 1, invalid: 1, ranked: 0 });
    expect(selected[2]?.counts.ranked).toBe(1);
    expect(selected[2]?.catalog).toMatchObject({ retrieval: 'provider', suggestions: 1 });
    expect(selected[3]?.catalog).toMatchObject({ retrieval: 'fallback', suggestions: 0 });
    expect(JSON.stringify(events)).not.toContain('sensitive');
    await tracing.forceFlush();
    const fields = exporter
      .getFinishedSpans()
      .filter(span => span.name === 'adf.memory')
      .map(span => span.attributes);
    expect(fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ 'adf.stage': 'select', 'adf.memory.unverified': 1 }),
        expect.objectContaining({ 'adf.stage': 'select', 'adf.outcome': 'fallback' }),
        expect.objectContaining({ 'adf.stage': 'recall', 'adf.outcome': 'returned' }),
        expect.objectContaining({ 'adf.stage': 'observe', 'adf.outcome': 'completed' }),
      ]),
    );
    for (const privateValue of [
      first.fact,
      first.summary,
      'sensitive',
      'arm64',
      id,
      first.reportDigest,
    ]) {
      expect(JSON.stringify(fields)).not.toContain(privateValue);
    }
  } finally {
    await tracing.shutdown();
    trace.disable();
    context.disable();
  }
});

it('pages active development feedback in an existing exact scope without creating a journal', async () => {
  expect(() => MemoryHost.view(owner)).toThrow();
  expect(existsSync(owner.directory)).toBe(false);
  const writer = open();
  const original = await writer.observe(first);
  const latest = await writer.observe({ ...first, runId: 'second' });
  await writer.observe({ ...first, runId: 'overlap', topics: ['matrix'] });
  const reader = MemoryHost.view(owner);
  try {
    expect(reader.records(scope, 0, 1)).toMatchObject({
      total: 2,
      records: [{ id: latest, state: 'local' }],
    });
    expect(reader.records(scope, 1, 1).records[0]?.id).toBe(original);
    expect(reader.records(scope, 0, 10, first.runId).total).toBe(1);
    expect(() => reader.records(scope, 0, 1000)).toThrow();
    expect(reader.rsi.history({ workflow: scope.workflow, role: scope.role, node })).toEqual([]);
    writer.retract(original, 'Superseded.');
    expect(reader.records(scope).total).toBe(1);
    expect(reader.inspect(original).retired).toEqual({ reason: 'Superseded.' });
    const db = new DatabaseSync(join(owner.directory, 'memory.sqlite'), { readOnly: true });
    try {
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='rsi_events'").get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  } finally {
    reader.close();
  }
});

it('records the first verified read order separately from the original catalog order', async () => {
  const project = open();
  await project.observe(first);
  await project.observe({
    ...first,
    runId: 'other',
    reportDigest: digest('other'),
    fact: 'A different result',
  });
  const frozen = await project.freeze(request, blobs);
  const snapshot = frozen.manifest.snapshots.generate!;
  const session = frozen.session('generate', event => {
    appendFileSync(
      join(blobs.dataDir, 'memory-recall.jsonl'),
      `${JSON.stringify({ attemptId: 'session', role: 'generate', snapshot, ...event })}\n`,
    );
  });
  for (const id of ['M2', 'M2', 'M1']) session.recall(id);
  expect(readMemoryCatalog(blobs, 'generate', snapshot).entries).toMatchObject([
    { id: 'M1', reads: 1, firstRead: 3 },
    { id: 'M2', reads: 2, firstRead: 1 },
  ]);
});

it('counts unique run feedback and sessions offline, tolerating missing or torn telemetry', async () => {
  const sink = recordMemoryActivity(blobs.dataDir);
  const project = MemoryHost.open(owner, undefined, sink);
  opened.push(project);
  const source = await project.observe(first);
  const run = await project.freeze(request, blobs);
  const feedback = { ...first, runId: request.runId };
  await project.observe(feedback);
  await project.observe(feedback);
  const log = join(blobs.dataDir, 'memory-recall.jsonl');
  const record = (event: object) =>
    appendFileSync(
      log,
      `${JSON.stringify({
        attemptId: 'session',
        role: 'generate',
        snapshot: run.manifest.snapshots.generate,
        ...event,
      })}\n`,
    );
  record({ event: 'start' });
  record({ event: 'start' });
  record({ event: 'listed' });
  record({ event: 'listed' });
  const session = run.session('generate', record);
  session.recall('bad');
  const detail = session.recall('M1')!;
  record({ event: 'recall', snapshot: digest('another snapshot'), bytes: 999 });
  const activity = () => readMemoryActivity(blobs.dataDir, run.manifest);
  expect(activity()).toMatchObject({
    partial: false,
    roles: {
      generate: {
        feedback: 1,
        sessions: 1,
        listed: 1,
        queried: 1,
        reads: 1,
        refused: 1,
        unknownEntry: 1,
        bytes: Buffer.byteLength(detail),
      },
    },
  });
  expect(JSON.stringify(activity())).not.toContain(source);
  const catalog = () => readMemoryCatalog(blobs, 'generate', run.manifest.snapshots.generate!);
  expect(catalog()).toMatchObject({
    partial: false,
    entries: [{ reads: 1, firstRead: 1, entry: { text: first.fact, sources: [{ id: source }] } }],
  });
  expect(() => readMemoryCatalog(blobs, 'fix', run.manifest.snapshots.generate!)).toThrow();
  record({ event: 'recall', id: 'M1', response: digest('wrong'), sources: [source] });
  expect(catalog()).toMatchObject({ partial: true, entries: [{ reads: 1 }] });
  appendFileSync(log, '{"partial":');
  expect(activity().partial).toBe(true);
  const broken = MemoryHost.open(owner, undefined, () => {
    throw new Error('observer failed');
  });
  opened.push(broken);
  expect(await broken.observe(first)).toBe(source);
  expect((await broken.freeze(request, blobs)).manifest).toEqual(run.manifest);
});

it('denies unapproved exports, invalid roles, unsafe directories and holdout feedback before provider I/O', async () => {
  expect(() => open(owner, provider)).toThrow(/grant/);
  expect(() => open({ ...owner, hindsight: { baseUrl: 'https://example.invalid' } })).toThrow();
  expect(() =>
    open({ ...owner, allowExport: true, hindsight: { baseUrl: 'http://example.invalid' } }),
  ).toThrow();
  const project = open({ ...owner, allowExport: true }, provider);
  await expect(
    project.observe({ ...first, partition: 'holdout' } as unknown as MemoryObservation),
  ).rejects.toThrow();
  await expect(project.observe({ ...first, topics: ['secret'] })).rejects.toThrow();
  await expect(
    project.freeze({ ...request, taskDigest: [request.taskDigest] as unknown as string }, blobs),
  ).rejects.toThrow(/Invalid memory run/);
  const forbidden = withMemory(agent, { topics: ['unknown'] });
  await expect(
    project.freeze({ ...request, roles: { generate: forbidden } }, blobs),
  ).rejects.toThrow();
  expect(() => withMemory(agent, { topics: ['matrix'], query: 'raw' })).toThrow();
  expect(() =>
    withMemory({ ...agent, runner: { id: 'shell-exec', version: 1 } }, { topics: ['matrix'] }),
  ).toThrow();
  expect(() => open({ ...owner, project: 'other' })).toThrow(/project/);
  chmodSync(owner.directory, 0o755);
  expect(() => open()).toThrow(/private/);
  expect(provider.retain).not.toHaveBeenCalled();
  expect(provider.recall).not.toHaveBeenCalled();
});

it('keeps pending and uncertain transfers local and never sends them twice', async () => {
  const policy = { ...owner, allowExport: true };
  const project = open(policy, provider);
  const concurrent = open(policy, provider);
  const transfer = deferred<void>();
  provider.retain.mockReturnValueOnce(transfer.promise);
  const pending = project.observe(first);
  const id = await concurrent.observe(first);
  expect(concurrent.retention(id)).toBe('pending');
  transfer.reject(new Error('ambiguous timeout'));
  expect(await pending).toBe(id);
  expect(project.retention(id)).toBe('unknown');
  expect(await concurrent.observe(first)).toBe(id);
  expect(provider.retain).toHaveBeenCalledTimes(1);
  const run = await project.freeze(request, blobs);
  expect(run.preview('generate')).toContain(first.fact);
  expect(provider.recall).not.toHaveBeenCalled();
});

it('reconciles ambiguous transfers once against the original provider without resending', async () => {
  const policy = { ...owner, allowExport: true };
  const project = open(policy, provider);
  provider.retain.mockRejectedValue(new Error('lost acknowledgement'));
  const id = await project.observe(first);
  const receipt = {
    providerId: provider.id,
    state: 'completed' as const,
    evidenceDigest: digest(['provider receipt', id]),
  };
  expect(() => open(policy, { ...provider, id: 'other' }).reconcile(id, receipt)).toThrow();
  expect(() => open().reconcile(id, receipt)).toThrow();
  expect(() => project.reconcile(id, { ...receipt, evidenceDigest: 'invalid' })).toThrow();
  expect(project.retention(id)).toBe('unknown');
  expect(project.reconcile(id, receipt)).toBe('completed');
  const other = open(policy, provider);
  expect(other.reconcile(id, receipt)).toBe('completed');
  expect(other.inspect(id).reconciliation).toMatchObject({ ...receipt, previous: 'unknown' });
  expect(() => other.reconcile(id, { ...receipt, state: 'local' })).toThrow();
  expect(() => other.reconcile(id, { ...receipt, evidenceDigest: digest('other') })).toThrow();
  provider.recall.mockResolvedValue([
    { sources: [id], text: 'Confirmed source', uncertainty: 'high' },
  ]);
  expect((await other.freeze(request, blobs)).preview('generate')).toContain('Confirmed source');
  expect(await other.observe(first)).toBe(id);
  expect(provider.retain).toHaveBeenCalledTimes(1);
});

it('closes orphaned sends locally and excludes retired sources from reconciliation', async () => {
  const project = open({ ...owner, allowExport: true }, provider);
  provider.retain.mockRejectedValue(new Error('offline'));
  const id = await project.observe(first);
  const retired = await project.observe({ ...first, runId: 'old' });
  project.retract(retired, 'withdrawn');
  const receipt = {
    providerId: provider.id,
    state: 'local' as const,
    evidenceDigest: digest('absent'),
  };
  expect(() => project.reconcile(retired, receipt)).toThrow();
  // Recreate a writer crash after claim, before a durable acknowledgement.
  const db = new DatabaseSync(join(owner.directory, 'memory.sqlite'));
  try {
    db.prepare("UPDATE feedback SET state='pending' WHERE id=?").run(id);
  } finally {
    db.close();
  }
  expect(project.reconcile(id, receipt)).toBe('local');
  expect(project.inspect(id).reconciliation?.previous).toBe('pending');
  expect(await project.observe(first)).toBe(id);
  expect(provider.retain).toHaveBeenCalledTimes(2);
  await project.freeze(request, blobs);
  expect(provider.recall).not.toHaveBeenCalled();
});

it('validates asynchronous providers and ignores malformed acknowledgements and sources', async () => {
  const policy = { ...owner, allowExport: true };
  const remote = {
    id: 'independent-provider',
    submit: vi.fn<AsyncMemoryProvider['submit']>().mockResolvedValue('operation'),
    check: vi.fn<AsyncMemoryProvider['check']>().mockResolvedValue('completed'),
    recall: provider.recall,
  };
  expect(() => open(policy, { ...remote, retain: provider.retain })).toThrow(/provider/);
  expect(() =>
    open(policy, { ...remote, check: undefined } as unknown as AsyncMemoryProvider),
  ).toThrow(/provider/);
  const project = open(policy, remote);
  remote.submit.mockResolvedValueOnce('');
  expect(project.retention(await project.observe({ ...first, runId: 'invalid' }))).toBe('unknown');
  const id = await project.observe(first);
  remote.check.mockResolvedValueOnce('invalid' as 'submitted');
  await project.freeze(request, blobs);
  expect(project.retention(id)).toBe('submitted');
  expect(project.inspect(id)).toMatchObject({ providerId: remote.id, operationId: 'operation' });
  expect(provider.recall).not.toHaveBeenCalled();
  provider.recall.mockResolvedValue([
    { sources: Array<string>(2), text: 'Missing IDs', uncertainty: 'low' },
    { sources: [id], text: 'Confirmed inference', uncertainty: 'medium' },
  ]);
  const next = await project.freeze({ ...request, runId: 'confirmed' }, blobs);
  expect(project.retention(id)).toBe('completed');
  expect(next.preview('generate')).toContain('Confirmed inference');
  expect(next.preview('generate')).not.toContain('Missing IDs');
  expect(remote.check).toHaveBeenCalledWith(
    { project: owner.project, workflow: scope.workflow, role: scope.role },
    'operation',
  );
});

it('uses attributed suggestions only from confirmed active same-scope prior runs and falls back locally', async () => {
  const project = open({ ...owner, allowExport: true }, provider);
  const id = await project.observe(first);
  const retired = await project.observe({ ...first, runId: 'expired' });
  project.retract(retired, 'obsolete');
  const wrongRole = await project.observe({ ...first, role: 'fix' });
  const current = await project.observe({ ...first, runId: request.runId });
  const unsupported = (other: string) => ({
    text: `leak-${other}`,
    sources: [id, other],
    uncertainty: 'low' as const,
  });
  const suggestion = {
    text: 'Consider two lanes first.',
    sources: [id],
    uncertainty: 'high' as const,
  };
  provider.recall.mockResolvedValueOnce([
    unsupported(retired),
    unsupported(current),
    unsupported(wrongRole),
    unsupported('unknown'),
    { ...suggestion, text: 'missing', sources: [] },
    suggestion,
    suggestion,
  ]);
  const run = await project.freeze(request, blobs);
  expect(run.status().generate?.retrieval).toBe('provider');
  const preview = JSON.parse(run.preview('generate'));
  expect(preview.entries).toHaveLength(1);
  expect(preview.entries[0]).toMatchObject({
    kind: 'fact',
    text: first.fact,
    suggestion: { uncertainty: 'high', text: suggestion.text },
  });
  expect(preview.catalog).not.toContain(suggestion.text);
  expect(preview.catalog).toContain('uncertainty=high');
  expect(preview.catalog).not.toContain('leak');
  expect(project.exportDevelopment(scope).documents.map(item => item.id)).toEqual([current, id]);
  provider.recall.mockRejectedValueOnce(new Error('remote offline'));
  expect((await project.freeze(request, blobs)).preview('generate')).toBe(run.preview('generate'));
  expect(provider.recall).toHaveBeenCalledTimes(1);
  const fallback = await project.freeze({ ...request, runId: 'later' }, blobs);
  expect(fallback.status().generate).toMatchObject({ retrieval: 'fallback', entries: 1 });
  expect(fallback.preview('generate')).toContain(first.fact);
});

it('freezes all roles before asynchronous enrichment and converges on one snapshot under contention', async () => {
  const policy = { ...owner, allowExport: true };
  const writer = open(policy, provider);
  const reader = open(policy, provider);
  const id = await writer.observe(first);
  const other = { ...first, role: 'fix', summary: 'other role', fact: 'other detail' };
  await writer.observe(other);
  const calls = deferred<readonly { text: string; sources: string[]; uncertainty: 'high' }[]>();
  provider.recall.mockReturnValueOnce(calls.promise);
  const both = { ...request, roles: { generate: node, fix: node } };
  const slow = reader.freeze(both, blobs);
  await writer.observe({ ...other, runId: 'late', fact: 'late truth' });
  const fast = await writer.freeze(both, blobs);
  calls.resolve([{ text: 'delayed provider', sources: [id], uncertainty: 'high' }]);
  const repeated = await slow;
  expect(repeated.manifest).toEqual(fast.manifest);
  expect(repeated.preview('generate')).not.toContain('delayed provider');
  expect(repeated.preview('generate')).not.toContain(other.fact);
  expect(repeated.preview('fix')).toContain(other.fact);
  const before = deferred<never[]>();
  provider.recall.mockReturnValueOnce(before.promise);
  const frozen = reader.freeze({ ...both, runId: 'last' }, blobs);
  await writer.observe({ ...other, runId: 'later', fact: 'concurrent write' });
  before.resolve([]);
  expect((await frozen).preview('fix')).not.toContain('concurrent write');
});

it('rechecks withdrawn sources after provider I/O without admitting newer feedback', async () => {
  const policy = { ...owner, allowExport: true };
  const writer = open(policy, provider);
  const reader = open(policy, provider);
  const original = await writer.observe(first);
  const reply = deferred<Awaited<ReturnType<MemoryProvider['recall']>>>();
  provider.recall.mockReturnValueOnce(reply.promise);
  const pending = reader.freeze(request, blobs);
  expect(provider.recall).toHaveBeenCalledOnce();
  const replacement = await writer.correct(original, {
    runId: 'replacement',
    reportDigest: digest('new'),
    summary: 'corrected',
    fact: 'newer feedback',
  });
  reply.resolve(
    [original, replacement].map(id => ({
      sources: [id],
      text: 'inadmissible advice',
      uncertainty: 'low' as const,
    })),
  );
  expect((await pending).status().generate?.entries).toBe(0);
  const next = await reader.freeze({ ...request, runId: 'after-correction' }, blobs);
  expect(next.status().generate).toMatchObject({ entries: 1, corrections: 1 });
  expect(next.preview('generate')).toContain('newer feedback');
});

it('keeps a proposal distinct from measured facts, freezes it for Recall and respects narrower grants', async () => {
  const context = { includeStrategy: true as const, metrics: ['width', 'rows'] };
  const project = open(
    { ...owner, sources: evaluationSources, context, allowExport: true },
    provider,
  );
  const observation = {
    ...first,
    attemptId: 'evaluate',
    evalSpecDigest: digest('spec'),
    context: { proposal: 'Try a 4×24 tile.\nCheck tail handling.', metrics: { width: 96 } },
  };
  const id = await project.observe(observation);
  expect(project.inspect(id).document.fact).toBe(first.fact);
  const evidence = provider.retain.mock.calls[0]![0];
  expect(evidence.fact).toContain('Workload metrics: {"width":96}');
  expect(evidence.fact).toContain('Unverified proposal before measurement');
  expect(evidence.fact).toContain(JSON.stringify(observation.context.proposal));
  const frozen = await project.freeze(request, blobs);
  const preview = JSON.parse(frozen.preview('generate'));
  expect(preview.catalog).toContain('Same input. width=96.');
  expect(preview.catalog).not.toContain('4×24');
  expect(preview.entries[0]).toMatchObject({
    kind: 'fact',
    text: first.fact,
    context: observation.context,
  });
  expect(JSON.parse(frozen.session('generate', vi.fn()).recall('M1')!)).toEqual(preview.entries[0]);
  expect(
    readMemoryCatalog(blobs, 'generate', frozen.manifest.snapshots.generate!).entries[0]?.excerpt,
  ).toBe('Same input. width=96. Validated unrolling');

  for (const limited of [
    owner,
    { ...owner, sources: evaluationSources, context: { metrics: ['width'] } },
    {
      ...owner,
      sources: evaluationSources,
      context: { includeStrategy: true as const, metrics: ['rows'] },
    },
  ]) {
    const reader = open(limited);
    expect(() => reader.inspect(id)).toThrow();
    expect(reader.exportDevelopment(scope).documents).toEqual([]);
    await expect(reader.freeze(request, blobs)).rejects.toThrow(/binding conflict/);
    const fresh = await reader.freeze({ ...request, runId: digest(limited) }, blobs);
    expect(fresh.status().generate?.entries).toBe(0);
    expect(() => new MemoryRun(limited, request, frozen.manifest, blobs)).toThrow();
  }
  await project.correct(id, {
    fact: 'Retest before selecting a tile.',
    summary: 'Retest',
    reportDigest: digest('human'),
    runId: 'review',
  });
  const future = await project.freeze({ ...request, runId: 'future' }, blobs);
  expect(future.preview('generate')).not.toContain('4×24');
  expect(frozen.preview('generate')).toContain('4×24');
});

it('rejects unauthorized or ill-formed context before exporting anything', async () => {
  const project = open(
    {
      ...owner,
      sources: evaluationSources,
      allowExport: true,
      context: { includeStrategy: true, metrics: ['width'] },
    },
    provider,
  );
  const input = { ...first, attemptId: 'evaluation', evalSpecDigest: digest('spec') };
  for (const context of [
    {},
    { proposal: '' },
    { proposal: '行'.repeat(342) },
    { metrics: {} },
    { metrics: { width: NaN } },
    { metrics: { unknown: 1 } },
    { metrics: { width: 'secret' } },
    { proposal: 'note', logs: 'secret' },
  ]) {
    await expect(project.observe({ ...input, context } as MemoryObservation)).rejects.toThrow();
  }
  const context = { proposal: 'unverified' };
  await expect(open(owner).observe({ ...input, context })).rejects.toThrow();
  await expect(project.observe({ ...input, context, role: 'diagnose' })).rejects.toThrow();
  await expect(project.observe({ ...input, context, workflow: 'bug-triage' })).rejects.toThrow();
  await expect(project.observe({ ...first, context, attemptId: 'evaluation' })).rejects.toThrow();
  for (const invalid of [
    {},
    { metrics: [] },
    { metrics: ['width', 'width'] },
    { metrics: ['adf.strategy.unroll'] },
    { includeStrategy: 'yes' },
  ]) {
    expect(() => open({ ...owner, context: invalid } as MemoryPolicy)).toThrow();
  }
  for (const recallHint of ['', 'x'.repeat(161), 'two\nlines']) {
    expect(() =>
      open({
        ...owner,
        allowExport: true,
        hindsight: { baseUrl: 'http://127.0.0.1:8888', recallHint },
      }),
    ).toThrow();
  }
  expect(provider.retain).not.toHaveBeenCalled();
});

it('groups Hindsight strategy comparisons by workload but recalls across related inputs', async () => {
  const writes: { tags: string[]; observation_scopes: string; content: string }[] = [];
  const operation = 'd5dae98e-0fe1-4bcb-8872-409d9240cdef';
  const bank = `adf-${digest(owner.project)}`;
  const recall = vi.fn();
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/memories/recall')) {
      recall(JSON.parse(String(options.body)));
      return Response.json({ results: [] });
    }
    if (url.endsWith('/memories')) {
      writes.push(JSON.parse(String(options.body)).items[0]);
      return Response.json({
        bank_id: bank,
        success: true,
        items_count: 1,
        async: true,
        operation_id: operation,
      });
    }
    return Response.json({ operation_id: operation, status: 'completed' });
  });
  const project = open({
    ...owner,
    sources: evaluationSources,
    strategyMetrics: ['unroll', 'neon'],
    allowExport: true,
    hindsight: { baseUrl: 'http://127.0.0.1:8888', recallHint: '适用场景' },
    context: { includeStrategy: true, metrics: ['width'] },
  });
  const write = (runId: string, strategy: string, task: string, spec: string) =>
    project.observe({
      ...first,
      runId,
      attemptId: 'evaluation',
      taskDigest: digest(task),
      implementation: {
        strategies: [strategy],
        candidateDigest: digest(runId),
        evalSpecDigest: digest(spec),
        generatorEnvelopeDigest: digest(['generate', runId]),
      },
      fact: `Measured ${strategy} on ARM64`,
    });
  await write('a', 'unroll', 'source', 'spec');
  await write('b', 'neon', 'source', 'spec');
  await write('c', 'neon', 'source', 'other-spec');
  await write('d', 'neon', 'other-source', 'spec');
  await project.observe({
    ...first,
    runId: 'no-features',
    attemptId: 'evaluate',
    taskDigest: digest('source'),
    evalSpecDigest: digest('spec'),
    context: { proposal: 'Consider two counters.' },
  });
  for (const [index, width] of [96, 96, 128].entries()) {
    await project.observe({
      ...first,
      runId: `dimension-${index}`,
      attemptId: 'evaluate',
      taskDigest: digest('source'),
      evalSpecDigest: digest('spec'),
      context: { proposal: `variation ${index}`, metrics: { width } },
    });
  }
  expect(writes).toHaveLength(8);
  expect(writes[5]!.tags).toEqual(writes[6]!.tags);
  expect(writes[5]!.tags).not.toEqual(writes[7]!.tags);
  expect(writes[4]!.content).toContain('Consider two counters.');
  expect(writes[4]!.tags).toEqual(writes[0]!.tags);
  expect(writes[0]!.content).toBe('[arm64, matrix] Measured unroll on ARM64');
  expect(writes.every(item => item.observation_scopes === 'combined')).toBe(true);
  expect(writes[0]!.tags).toEqual(writes[1]!.tags);
  expect(new Set(writes.map(item => item.tags.at(-1))).size).toBe(5);
  expect(writes[0]!.tags.at(-1)).toMatch(/^workload-[0-9a-f]{64}$/);
  await project.freeze(request, blobs);
  expect(recall).toHaveBeenCalledWith(
    expect.objectContaining({
      query: 'compiler-opt generate arm64 matrix 适用场景',
      tags: writes[0]!.tags.slice(0, -1),
      tags_match: 'all_strict',
    }),
  );
});

it('keeps a cross-input update only with confirmed comparable evidence and preserves old catalogs', async () => {
  const options = { baseUrl: 'http://127.0.0.1:8888', compareInputs: true as const };
  const policy = { ...owner, allowExport: true, hindsight: options };
  expect(() => open(policy)).toThrow(/context metrics/);
  expect(() => open({ ...policy, context: { includeStrategy: true } })).toThrow(/context metrics/);
  const configured = {
    ...policy,
    sources: evaluationSources,
    context: { metrics: ['columns', 'rows'] },
  };
  const project = open(configured);
  const writes: { tags: string[]; observation_scopes: string[][] | string }[] = [];
  const operation = 'd5dae98e-0fe1-4bcb-8872-409d9240cdef';
  let observations: object[] = [];
  const source_facts: Record<string, { document_id: string }> = {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/memories/recall'))
      return Response.json({ results: observations, source_facts });
    if (!url.endsWith('/memories'))
      return Response.json({ operation_id: operation, status: 'completed' });
    const [item] = JSON.parse(String(init.body)).items;
    writes.push(item);
    source_facts[item.document_id] = { document_id: item.document_id };
    return Response.json({
      bank_id: `adf-${digest(owner.project)}`,
      success: true,
      async: true,
      items_count: 1,
      operation_id: operation,
    });
  });
  const record = (runId: string, columns: number, fields: Partial<MemoryObservation> = {}) =>
    project.observe({
      ...first,
      runId,
      taskDigest: digest(['input', columns]),
      reportDigest: digest(runId),
      evalSpecDigest: digest('eval'),
      attemptId: 'evaluate',
      context: { metrics: { columns, rows: 160 } },
      ...fields,
    });
  const small = await record('small', 64);
  const groups = writes[0]!.observation_scopes;
  if (typeof groups === 'string') throw new Error('Missing comparison scope');
  expect(groups).toHaveLength(2);
  const [specific, shared] = groups;
  expect(specific?.at(-1)).toMatch(/^workload-[0-9a-f]{64}$/);
  expect(shared?.at(-1)).toMatch(/^comparison-[0-9a-f]{64}$/);
  expect(writes[0]!.tags).toEqual([...specific!, shared!.at(-1)]);
  const suggestion = (text: string, ...ids: string[]) => ({
    type: 'observation',
    text,
    source_fact_ids: ids,
    tags: shared,
  });
  observations = [
    suggestion('premature comparison', small),
    { ...suggestion('try fusion', small), tags: specific },
  ];
  const early = await project.freeze(request, blobs);
  const before = early.preview('generate');
  expect(before).toContain('try fusion');
  expect(before).not.toContain('premature');
  const wide = await record('wide', 128, { context: { metrics: { rows: 160, columns: 128 } } });
  expect(writes[1]!.observation_scopes[0]).not.toEqual(specific);
  expect(writes[1]!.observation_scopes[1]).toEqual(shared);
  const invalid = [
    await record('other-spec', 128, { evalSpecDigest: digest('other') }),
    await record('other-topics', 128, { topics: ['matrix'] }),
    await record('other-fields', 128, { context: { metrics: { columns: 128 } } }),
    await record('duplicate', 64),
  ];
  for (const index of [2, 3, 4]) expect(writes[index]!.observation_scopes[1]).not.toEqual(shared);
  observations = [
    ...invalid.map(id => suggestion('invalid comparison', small, id)),
    { ...suggestion('incomplete citations', small, wide), proof_count: 3 },
    { ...suggestion('retest each width', small, wide), proof_count: 2 },
  ];
  const next = await project.freeze({ ...request, runId: 'updated' }, blobs);
  const after = next.preview('generate');
  expect(JSON.parse(after).entries).toContainEqual(
    expect.objectContaining({
      kind: 'suggestion',
      crossInput: true,
      text: 'retest each width',
      uncertainty: 'unknown',
    }),
  );
  expect(after).not.toMatch(/invalid comparison|incomplete citations/);
  const snapshot = JSON.parse(after);
  expect(snapshot.catalog).toContain('suggestion across inputs');
  expect(snapshot.entries[1].sources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ metrics: { columns: 64, rows: 160 } }),
      expect.objectContaining({ metrics: { columns: 128, rows: 160 } }),
    ]),
  );
  expect((await project.freeze(request, blobs)).preview('generate')).toBe(before);
  const strict = open({ ...configured, hindsight: { baseUrl: options.baseUrl } });
  const local = await strict.freeze({ ...request, runId: 'strict' }, blobs);
  expect(local.preview('generate')).not.toContain('retest each width');
  project.retract(small, 'bad measurement');
  const withdrawn = await project.freeze({ ...request, runId: 'withdrawn' }, blobs);
  expect(withdrawn.preview('generate')).not.toContain('retest each width');
  expect(next.preview('generate')).toBe(after);
  expect(JSON.stringify(project.exportDevelopment(scope))).not.toContain('retest each width');
});

it('restricts Hindsight wire data, supports attributed observations and does not embed credentials', async () => {
  const transport = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', transport);
  vi.stubEnv('ADF_TEST_HINDSIGHT_KEY', 'owner-secret');
  const baseUrl = 'https://hindsight.invalid';
  const bank = `adf-${digest(owner.project)}`;
  const project = open({
    ...owner,
    allowExport: true,
    hindsight: { baseUrl, apiKeyEnv: 'ADF_TEST_HINDSIGHT_KEY' },
  });
  const operation = 'd5dae98e-0fe1-4bcb-8872-409d9240cdef';
  transport.mockResolvedValueOnce(
    Response.json({
      bank_id: bank,
      success: true,
      items_count: 1,
      async: true,
      operation_id: operation,
    }),
  );
  const id = await project.observe({ ...first, rawLog: 'private' } as MemoryObservation);
  expect(project.retention(id)).toBe('submitted');
  expect(transport.mock.calls[0]?.[0]).toBe(`${baseUrl}/v1/default/banks/${bank}/memories`);
  const submitted = transport.mock.calls[0]![1]!;
  expect(submitted.redirect).toBe('error');
  expect(submitted.headers).toMatchObject({ authorization: 'Bearer owner-secret' });
  expect(String(submitted.body)).not.toContain('private');
  const item = JSON.parse(String(submitted.body)).items[0];
  expect(item.document_id).toBe(id);
  expect(JSON.parse(String(submitted.body)).async).toBe(true);
  transport.mockResolvedValueOnce(Response.json({ operation_id: operation, status: 'processing' }));
  const interim = await project.freeze({ ...request, runId: 'processing' }, blobs);
  expect(interim.status().generate?.retrieval).toBe('local');
  expect(interim.preview('generate')).toContain(first.fact);
  expect(transport.mock.calls[1]?.[0]).toBe(
    `${baseUrl}/v1/default/banks/${bank}/operations/${operation}`,
  );
  expect(transport.mock.calls[1]?.[1]?.method).toBe('GET');
  transport.mockResolvedValueOnce(Response.json({ operation_id: operation, status: 'completed' }));
  transport.mockResolvedValueOnce(
    Response.json({
      results: [
        { type: 'observation', text: 'Test more widths.', source_fact_ids: ['doc'] },
        { type: 'observation', text: 'forged', source_fact_ids: ['doc', 'lost'] },
        { type: 'observation', text: 'duplicate-source', source_fact_ids: ['doc'] },
        { type: 'world', text: 'model rewrite', document_id: id },
      ],
      source_facts: { doc: { document_id: id } },
    }),
  );
  const run = await project.freeze(request, blobs);
  expect(project.retention(id)).toBe('completed');
  const body = JSON.parse(String(transport.mock.calls[3]?.[1]?.body));
  expect(body.tags).toEqual(item.tags);
  expect(body.tags_match).toBe('all_strict');
  expect(body.include.source_facts).toBeTruthy();
  expect(body.query).not.toContain(first.fact);
  expect(run.preview('generate')).toContain('Test more widths.');
  expect(run.preview('generate')).not.toMatch(
    /model rewrite|duplicate-source|forged|owner-secret|hindsight.invalid/,
  );
  expect(transport).toHaveBeenCalledTimes(4);
});

it('checks at most ten operations without leaving older ones behind a busy queue', async () => {
  let submitted = 0;
  const checks: string[] = [];
  const operationId = (number: number) =>
    `12345678-1234-1234-1234-${String(number).padStart(12, '0')}`;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/memories')) {
      submitted++;
      return Response.json({
        success: true,
        async: true,
        items_count: 1,
        bank_id: `adf-${digest(owner.project)}`,
        operation_id: operationId(submitted),
      });
    }
    if (url.endsWith('/recall')) return Response.json({ results: [] });
    const operation = url.split('/').at(-1)!;
    checks.push(operation);
    return Response.json({
      operation_id: operation,
      status: operation === operationId(1) ? 'completed' : 'pending',
    });
  });
  const project = open({
    ...owner,
    allowExport: true,
    hindsight: { baseUrl: 'https://hindsight.invalid' },
  });
  const ids = [];
  for (let index = 0; index < 20; index++)
    ids.push(await project.observe({ ...first, runId: `write-${index}` }));
  for (let index = 0; index < 20; index++) {
    checks.length = 0;
    await project.freeze({ ...request, runId: `poll-${index}` }, blobs);
    expect(checks).toHaveLength(10);
    expect(new Set(checks).size).toBe(10);
  }
  expect(project.retention(ids[0]!)).toBe('completed');
  expect(project.retention(ids[1]!)).toBe('submitted');
  expect(submitted).toBe(20);
});

it('[os-agent] contains real HTTP faults and serves pinned Recall without a live service', async () => {
  const bank = `adf-${digest(owner.project)}`;
  const operation = '00000000-0000-0000-0000-000000000001';
  const calls: string[] = [];
  let mode = 'healthy';
  let documentId = '';
  const server = createServer(async (incoming, response) => {
    const path = incoming.url!.split('/').at(-1)!;
    calls.push(path);
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    if (path === 'memories') {
      if (mode === 'disconnect') return response.destroy();
      documentId = JSON.parse(Buffer.concat(chunks).toString()).items[0].document_id;
      return response.end(
        JSON.stringify({
          bank_id: bank,
          operation_id: operation,
          async: true,
          items_count: 1,
          success: true,
        }),
      );
    }
    if (path === operation)
      return response.end(JSON.stringify({ operation_id: operation, status: 'completed' }));
    if (mode === 'timeout') return;
    if (mode === 'redirect') return response.writeHead(307, { location: '/unexpected' }).end();
    if (mode === 'unavailable') return response.writeHead(503).end('not available');
    if (mode === 'malformed') return response.end('{');
    return response.end(
      JSON.stringify({
        results: [{ type: 'observation', text: 'Prior inference', source_fact_ids: ['a'] }],
        source_facts: { a: { document_id: documentId } },
        padding: mode === 'oversized' ? 'x'.repeat(1024 * 1024) : '',
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const policy = {
      ...owner,
      allowExport: true,
      hindsight: { baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 300 },
    };
    const project = open(policy);
    const id = await project.observe(first);
    expect(project.retention(id)).toBe('submitted');
    const frozen = await project.freeze(request, blobs);
    expect(project.retention(id)).toBe('completed');
    expect(frozen.preview('generate')).toContain('Prior inference');
    for (mode of ['unavailable', 'malformed', 'redirect', 'oversized', 'timeout']) {
      const fallback = await project.freeze({ ...request, runId: mode }, blobs);
      expect(fallback.status().generate?.retrieval).toBe('fallback');
      expect(fallback.preview('generate')).toContain(first.fact);
      expect(fallback.preview('generate')).not.toContain('Prior inference');
    }
    expect(calls).not.toContain('unexpected');
    mode = 'disconnect';
    const lost = { ...first, runId: 'disconnect' };
    const unknown = await project.observe(lost);
    expect(project.retention(unknown)).toBe('unknown');
    expect(await open(policy).observe(lost)).toBe(unknown);
    expect(calls.filter(call => call === 'memories')).toHaveLength(2);
    const before = calls.length;
    const restarted = open(policy).resume(request, frozen.manifest, blobs);
    const session = restarted.session('generate', () => {});
    expect(session.recall('M1')).toContain('Prior inference');
    expect(calls).toHaveLength(before);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('keeps an older semantic hit when its advice is folded into one catalog slot', async () => {
  const project = open({ ...owner, allowExport: true, limits: { entries: 1 } }, provider);
  const id = await project.observe(first);
  await project.observe({
    ...first,
    runId: 'recent',
    summary: 'recent but unrelated',
    fact: 'recent fact',
  });
  provider.recall.mockResolvedValueOnce([
    { text: 'Try a tail loop', sources: [id], uncertainty: 'medium' },
    { text: 'rephrased by provider', sources: [id], uncertainty: 'low', rankOnly: true },
  ]);
  const memory = await project.freeze(request, blobs);
  const preview = JSON.parse(memory.preview('generate'));
  expect(preview.entries).toHaveLength(1);
  expect(preview.catalog).toContain(first.summary);
  expect(preview.catalog).not.toContain('Try a tail loop');
  const detail = memory.session('generate', vi.fn()).recall('M1')!;
  expect(JSON.parse(detail)).toMatchObject({
    kind: 'fact',
    text: first.fact,
    suggestion: { text: 'Try a tail loop', uncertainty: 'medium' },
  });
  expect(detail).not.toContain('rephrased by provider');
});

it('prioritizes a matching task, then topic overlap and recency within the owner scope', async () => {
  const project = open();
  await project.observe({ ...first, topics: ['matrix'] });
  for (const [runId, topics] of [
    ['overlap', ['matrix', 'arm64']],
    ['older', ['matrix']],
    ['newer', ['arm64']],
    ['private', ['matrix', 'other']],
  ] as const) {
    await project.observe({ ...first, runId, topics, taskDigest: digest(runId), fact: runId });
  }
  const restricted = open({ ...owner, topics: ['matrix', 'arm64'] });
  const run = await restricted.freeze(request, blobs);
  const preview = JSON.parse(run.preview('generate'));
  expect(preview.catalog).toContain('Same input.');
  expect(preview.catalog).toContain('Different input.');
  expect(preview.entries.map((entry: { text: string }) => entry.text)).toEqual([
    first.fact,
    'overlap',
    'newer',
    'older',
  ]);
});

it('streams the same catalog as full semantic selection without a hit, including partial overlaps', async () => {
  const policy = { ...owner, limits: { entries: 12, catalogBytes: 4096, recallBytes: 1024 } };
  const local = open(policy);
  const complete = open({ ...policy, allowExport: true }, provider);
  const topics = [['arm64'], ['matrix', 'arm64'], ['other'], ['matrix'], ['matrix', 'other']];
  for (let index = 0; index < 55; index++) {
    const runId = `dev-${index}`;
    const id = await complete.observe({
      ...first,
      runId,
      topics: topics[index % topics.length]!,
      taskDigest: digest(index % 3),
      fact: index % 8 === 0 ? 'X'.repeat(2048) : `candidate ${index % 14}`,
    });
    if (index % 11 === 0)
      await complete.correct(id, {
        runId: `fix-${index}`,
        summary: 'trusted correction',
        fact: `correction ${index}`,
        reportDigest: digest(index),
      });
    else if (index % 9 === 0) complete.retract(id, 'not reproducible');
  }
  const { taskDigest: unused, ...withoutTask } = request;
  for (const [index, taskDigest] of [digest(1), digest(2), digest('unseen'), undefined].entries()) {
    const base = { ...withoutTask, ...(taskDigest ? { taskDigest } : {}) };
    const left = await local.freeze({ ...base, runId: `local-${index}` }, blobs);
    const right = await complete.freeze({ ...base, runId: `full-${index}` }, blobs);
    const actual = JSON.parse(left.preview('generate')).entries;
    expect(actual.length).toBeGreaterThan(6);
    expect(actual).toEqual(JSON.parse(right.preview('generate')).entries);
  }
  expect(provider.recall).toHaveBeenCalledTimes(4);
});

it('keeps multi-source suggestions separate from facts and excludes them from RSI and later retractions', async () => {
  const project = open({ ...owner, allowExport: true }, provider);
  const left = await project.observe(first);
  const right = await project.observe({ ...first, runId: 'right', fact: 'Two lanes passed.' });
  const suggestion = {
    text: 'Consider unrolling by two or four.',
    sources: [right, left, right],
    uncertainty: 'medium' as const,
  };
  provider.recall.mockResolvedValue([suggestion]);
  const run = await project.freeze(request, blobs);
  const preview = JSON.parse(run.preview('generate'));
  expect(preview.entries).toHaveLength(3);
  expect(preview.entries[0].kind).toBe('fact');
  const advice = preview.entries.find((entry: { kind: string }) => entry.kind === 'suggestion');
  expect(advice).toMatchObject({ text: suggestion.text, uncertainty: 'medium' });
  expect(advice.sources.map((item: { id: string }) => item.id)).toEqual([left, right].sort());
  expect(JSON.stringify(project.exportDevelopment(scope))).not.toContain(suggestion.text);
  project.retract(right, 'invalid result');
  const next = await project.freeze({ ...request, runId: 'after' }, blobs);
  expect(next.preview('generate')).not.toContain(suggestion.text);
  expect(run.preview('generate')).toContain(suggestion.text);
});
