import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest as digest } from '../../packages/kernel/dist/index.js';
import { BlobStore, MemoryHost, withMemory } from '../../packages/runtime/dist/host/index.js';

// Only --live contacts a provider. Every mode uses synthetic feedback and the public host API.
const topics = ['arm64', 'counting'];
import { compilerOptWorkflow } from '../../examples/compiler-opt/workflow.mjs';
const selection = { workflow: compilerOptWorkflow.id, role: 'generate', topics };
const taskCount = 31;
const sameTask = 9;
const generator = {
  kind: 'exec',
  runner: { id: 'codex', version: 1 },
  inputs: {},
  config: {},
  activationMode: 'explicit',
  outputs: {},
  outcomes: ['ok'],
};
const generate = withMemory(generator, { topics });

function policy(root) {
  return {
    project: 'synthetic-operations',
    directory: join(root, 'project'),
    sources: [{ workflow: selection.workflow, role: selection.role, ports: ['report'], includeEvaluation: true }],
    strategyMetrics: ['multi-bank-counters'],
    topics,
  };
}

function record(index) {
  const task = index % taskCount;
  return {
    ...selection,
    runId: 'dev-' + index,
    partition: 'development',
    taskDigest: digest(task),
    reportDigest: digest(['report', index]),
    summary: 'Verified synthetic score ' + index,
    fact: 'Synthetic measurement. ' + index + ' with independent counter arrays.',
    attemptId: 'evaluation-' + index,
    implementation: {
      candidateDigest: digest(['candidate', index]),
      generatorEnvelopeDigest: digest(['generator', index]),
      evalSpecDigest: digest(['spec', task]),
      strategies: ['multi-bank-counters'],
      measurement: {
        hardPassed: true,
        metric: 'speedup',
        direction: 'maximize',
        value: 1.15,
      },
    },
  };
}

const request = runId => ({
  workflow: selection.workflow,
  runId,
  roles: { generate },
  taskDigest: digest(sameTask),
});

function external(root, interrupt = false) {
  return MemoryHost.open(
    { ...policy(root), allowExport: true },
    {
      id: 'synthetic-external-write',
      async retain(evidence, id) {
        assert.equal(evidence.partition, 'development');
        appendFileSync(join(root, 'transfers'), id + '\n', { flush: true, mode: 0o600 });
        // Simulate termination after a side effect, before local acknowledgement.
        if (interrupt) process.exit(73);
      },
      async recall() {
        return [];
      },
    },
  );
}

const clients = 8;
const shared = 50;
const unique = 75;
async function writer(root, index) {
  const project = external(root, index === -1);
  if (index === -1) return project.observe(record(-1));
  try {
    for (let offset = 0; offset < shared; offset++) await project.observe(record(offset));
    for (let offset = 0; offset < unique; offset++)
      await project.observe(record(shared + index * unique + offset));
    const blobs = new BlobStore(join(root, 'client-' + index));
    const frozen = await project.freeze(request('shared'), blobs);
    process.stdout.write(frozen.manifest.snapshots.generate);
  } finally {
    project.close();
  }
}

function launch(root, index) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), 'writer', root, String(index)],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
    });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== (index === -1 ? 73 : 0)) reject(new Error('Writer failed: ' + code));
      else resolve(output);
    });
  });
}

async function contention(root) {
  const finished = await Promise.allSettled(
    Array.from({ length: clients }, (_, id) => launch(root, id)),
  );
  const snapshots = finished.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  assert.equal(new Set(snapshots).size, 1);
  assert.match(snapshots[0], /^[0-9a-f]{64}$/);
  await launch(root, -1);
  const project = external(root);
  try {
    const id = await project.observe(record(-1));
    assert.equal(project.retention(id), 'pending');
    await assert.rejects(project.observe({ ...record(-1), fact: 'different' }), /Conflicting/);
    const active = project.exportDevelopment(selection);
    const expected = shared + clients * unique + 1;
    assert.equal(active.documents.length, expected);
    const sent = readFileSync(join(root, 'transfers'), 'utf8').trim().split('\n');
    assert.equal(sent.length, expected);
    assert.deepEqual(new Set(sent), new Set(active.documents.map(row => row.id)));
    const blobs = new BlobStore(join(root, 'recovery'));
    const replay = await project.freeze(request('shared'), blobs);
    assert.equal(replay.manifest.snapshots.generate, snapshots[0]);
    const run = await project.freeze({ ...request('recovered'), taskDigest: digest(-1) }, blobs);
    assert.ok(run.preview('generate').includes(id));
    project.retract(id, 'invalidated after review');
    const next = await project.freeze(request('after-retraction'), blobs);
    assert.ok(!next.preview('generate').includes(id));
    assert.ok(run.preview('generate').includes(id));
    assert.equal(project.exportDevelopment(selection).documents.length, expected - 1);
    return {
      clients,
      attempted: clients * (shared + unique) + 2,
      documents: expected,
      uniqueTransfers: sent.length,
      frozenVersions: 1,
      acknowledgedAfterCrash: false,
    };
  } finally {
    project.close();
  }
}

// Measure both paths over the same 50,000 synthetic documents. The mock performs no I/O.
async function scale(root) {
  const size = 50000;
  const owner = { ...policy(root), topics: [...topics, 'other'] };
  let oldest;
  const provider = {
    id: 'synthetic-semantic',
    async retain(_evidence, id) {
      oldest ??= id;
    },
    async recall() {
      return [{ text: 'Synthetic first match', sources: [oldest], uncertainty: 'unknown' }];
    },
  };
  const semantic = MemoryHost.open({ ...owner, allowExport: true }, provider);
  const local = MemoryHost.open(owner);
  const blobs = new BlobStore(join(root, 'blobs'));

  async function sample(host, label, selected, sameInput = false) {
    const node = withMemory(generator, { topics: selected });
    const samples = [];
    for (let index = 0; index < 25; index++) {
      const task = request(label + '-' + index);
      task.roles.generate = node;
      if (!sameInput) task.taskDigest = digest(task.runId);
      const start = performance.now();
      const run = await host.freeze(task, blobs);
      samples.push(performance.now() - start);
      const { entries } = JSON.parse(run.preview('generate'));
      assert.equal(entries.length, label === 'miss' ? 0 : 5);
      if (host === semantic) assert.equal(entries[0].sources[0].id, oldest);
      else if (entries.length) {
        const last = size - 1;
        const latest = sameInput ? last - ((last - sameTask) % taskCount) : last;
        for (const [rank, entry] of entries.entries()) {
          const expected = latest - rank * (sameInput ? taskCount : 1);
          assert.equal(entry.sources[0].runId, 'dev-' + expected);
        }
      }
      assert.equal(
        host.resume(task, run.manifest, blobs).preview('generate'),
        run.preview('generate'),
      );
    }
    samples.sort((left, right) => left - right);
    return Number(samples[Math.ceil(samples.length * 0.95) - 1].toFixed(3));
  }

  try {
    for (let index = 0; index < size; index++) await semantic.observe(record(index));
    const freezeP95Ms = {
      sameInput: await sample(local, 'same', topics, true),
      newInput: await sample(local, 'new', topics),
      partial: await sample(local, 'partial', ['counting', 'other']),
      miss: await sample(local, 'miss', ['other']),
      semantic: await sample(semantic, 'semantic', topics),
    };
    const start = performance.now();
    const assessment = local.rsi.assess(selection, {
      strategy: 'multi-bank-counters',
      metric: 'speedup',
      direction: 'maximize',
      trialThreshold: 1,
      medianThreshold: 1.1,
      minTasks: taskCount,
      minCandidatesPerTask: 2,
      minTrials: 1,
    });
    assert.equal(assessment.support?.length, size);
    return { documents: size, freezeP95Ms, assessMs: Math.round(performance.now() - start) };
  } finally {
    local.close();
    semantic.close();
  }
}

// Two synthetic facts in a new bank. Only poll confirmed submissions, never repeat a write.
async function live(root) {
  const baseUrl = process.env.HINDSIGHT_URL;
  assert.ok(baseUrl, 'Set HINDSIGHT_URL to a dedicated Hindsight instance');
  const owner = {
    ...policy(root),
    project: randomUUID(),
    allowExport: true,
    hindsight: {
      baseUrl,
      ...(process.env.HINDSIGHT_API_KEY ? { apiKeyEnv: 'HINDSIGHT_API_KEY' } : {}),
    },
  };
  let ranked = 0;
  const project = MemoryHost.open(owner, undefined, event => {
    if (event.event === 'selection') ranked = event.counts.ranked;
  });
  const blobs = new BlobStore(join(root, 'blobs'));
  console.error('Test bank', 'adf-' + digest(owner.project));
  try {
    const ids = await Promise.all(
      [sameTask, sameTask + taskCount].map(index => project.observe(record(index))),
    );
    for (const seconds of [0, 1, 2, 4, 8, 15, 30]) {
      if (seconds) await wait(seconds * 1000);
      const run = await project.freeze(request(randomUUID()), blobs);
      const states = ids.map(id => project.retention(id));
      assert.ok(
        states.every(state => ['submitted', 'completed'].includes(state)),
        'Unconfirmed transfer',
      );
      if (states.every(state => state === 'completed') && ranked > 0) {
        const status = run.status().generate;
        assert.equal(status.retrieval, 'provider');
        return { states, ranked, suggestions: status.suggestions };
      }
    }
    throw new Error('Timed out waiting for confirmed transfers and a sourced Recall hit');
  } finally {
    project.close();
  }
}

const [mode, directory, index] = process.argv.slice(2);
if (mode === 'writer') {
  await writer(directory, Number(index));
} else {
  assert.ok(process.argv.length <= 3 && [undefined, '--scale', '--live'].includes(mode));
  const root = mkdtempSync(join(tmpdir(), 'adf-project-memory-'));
  try {
    const run = mode === '--live' ? live : mode === '--scale' ? scale : contention;
    console.log(JSON.stringify(await run(root), null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
