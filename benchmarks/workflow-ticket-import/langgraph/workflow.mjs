import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { taskAdapter } from './task-adapter.mjs';
import { validateTickets, validationGraph } from './parallel-validation.mjs';
import { evaluateEvalGate } from '../../../packages/experiment/dist/index.js';
import {
  canonicalJson,
  computeCanonicalDigest as hash,
} from '../../../packages/kernel/dist/index.js';
import { BlobStore, hostPython, hostToolVersion } from '../../../packages/runtime/dist/index.js';

const scripts = Object.fromEntries(
  ['import', 'verify'].map((name) => [
    name,
    readFileSync(new URL(`../${name}.py`, import.meta.url)),
  ]),
);
const graphSource = readFileSync(new URL(import.meta.url));
const parallelSource = readFileSync(new URL('./parallel-validation.mjs', import.meta.url));
const exec = promisify(execFile);
const State = Annotation.Root(
  Object.fromEntries(
    ['manifestId', 'prepareReceipt', 'candidateReceipt', 'reportReceipt'].map((key) => [
      key,
      Annotation(),
    ]),
  ),
);
const pointer = (digest) => ({ id: `artifact-${digest}`, version: 1, digest });
const allowed = ['standard', 'legacy-if-present'];

/** This fixture harness only runs its two pinned, repository-authored scripts. */
async function trusted(python, dir, code, args, inputs) {
  const stage = mkdtempSync(join(dir, 'script-'));
  try {
    writeFileSync(join(stage, 'trusted.py'), code, { flag: 'wx' });
    for (const [name, data] of Object.entries(inputs))
      writeFileSync(join(stage, name), canonicalJson(data), { flag: 'wx' });
    await exec(python, ['-I', 'trusted.py', ...args, 'output.json'], {
      cwd: stage,
      timeout: 10_000,
      maxBuffer: 65_536,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
    return JSON.parse(readFileSync(join(stage, 'output.json'), 'utf8'));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function workflow(dir, { parallel = false } = {}) {
  const tasks = taskAdapter(join(dir, 'tasks.sqlite'));
  const store = new BlobStore(join(dir, 'evidence'));
  const data = (id) => JSON.parse(store.read(id).toString('utf8'));
  const raw = async (bytes) => (await store.putBytes(bytes)).digest;
  const put = async (value) => raw(Buffer.from(canonicalJson(value)));
  const runner = {
    importerId: await raw(scripts.import),
    verifierId: await raw(scripts.verify),
    graphId: await raw(graphSource),
    python: hostPython(),
    ...(parallel ? { parallelId: await raw(parallelSource) } : {}),
  };
  const toolchain = { python: runner.python, version: hostToolVersion(runner.python) };
  const effects = [];
  async function saveReceipt(step, binding, value) {
    const id = await put({
      schema: 'adf-ticket-receipt/v1',
      step,
      binding,
      output: await put(value),
    });
    effects.push({ step, id });
    return id;
  }
  function receipt(id, step, binding) {
    const value = data(id);
    assert.equal(value.schema, 'adf-ticket-receipt/v1');
    assert.equal(value.step, step);
    if (binding) assert.equal(hash(value.binding), hash(binding));
    return value;
  }
  function manifest(id) {
    const m = data(id);
    assert.deepEqual(m.prefix.runner, runner);
    assert.deepEqual(data(m.evalSpecId).toolchain, toolchain);
    assert.equal(data(m.evalSpecId).parallelId ?? null, runner.parallelId ?? null);
    return m;
  }
  const importer = (mode, payload) =>
    trusted(runner.python, dir, scripts.import, [mode, 'input.json'], { 'input.json': payload });
  async function report(m, candidateReceiptId) {
    const candidate = receipt(candidateReceiptId, 'import');
    const spec = data(m.evalSpecId);
    const batch = {
      records: data(spec.testSetId),
      expected: data(spec.referenceId),
      candidate: data(candidate.output),
    };
    let active = 0;
    let maxActive = 0;
    const events = [];
    const verify = async (input) => {
      maxActive = Math.max(maxActive, ++active);
      try {
        return await trusted(
          runner.python,
          dir,
          scripts.verify,
          ['candidate.json', 'input.json', 'expect.json'],
          {
            'candidate.json': input.candidate,
            'input.json': input.records,
            'expect.json': input.expected,
          },
        );
      } finally {
        active--;
      }
    };
    const result = parallel
      ? await validateTickets(
          validationGraph(verify, (event) => events.push(event)),
          batch,
        )
      : { measured: await verify(batch) };
    if (parallel) {
      assert.equal(events.filter((event) => event === 'barrier').length, 1);
      assert.equal(events.at(-1), 'barrier');
    }
    return {
      candidatePointer: pointer(candidate.output),
      generatorEnvelopeDigest: hash(candidate.binding),
      evaluator: { id: 'ticket-verifier', version: 1, envelopeDigest: m.evalSpecId },
      evalSpecDigest: m.evalSpecId,
      ...result.measured,
      ...(result.validation
        ? { validation: { ...result.validation, maxActiveVerifiers: maxActive, events } }
        : {}),
    };
  }
  const graph = new StateGraph(State)
    .addNode('prepare', async (s) => {
      const m = manifest(s.manifestId);
      return {
        prepareReceipt: await saveReceipt(
          'prepare',
          m.prefix,
          await importer('prepare', data(m.prefix.inputId)),
        ),
      };
    })
    .addNode('import', async (s) => {
      const m = manifest(s.manifestId);
      const prepared = data(receipt(s.prepareReceipt, 'prepare', m.prefix).output);
      assert(allowed.includes(m.skill));
      const mode = m.skill === 'legacy-if-present' && prepared.hasLegacy ? 'legacy' : 'standard';
      const binding = { prepareReceipt: s.prepareReceipt, manifestId: s.manifestId, mode };
      const candidateReceipt = await tasks.submit(
        binding,
        async () => saveReceipt('import', binding, await importer(mode, prepared)),
        () => {
          if (process.env.ADF_TEST_KILL_AFTER_ACCEPT === '1') process.kill(process.pid, 'SIGKILL');
        },
      );
      receipt(candidateReceipt, 'import', binding);
      return { candidateReceipt };
    })
    .addNode('evaluate', async (s) => ({
      reportReceipt: await saveReceipt(
        'evaluate',
        { manifestId: s.manifestId, candidateReceipt: s.candidateReceipt },
        await report(manifest(s.manifestId), s.candidateReceipt),
      ),
    }))
    .addEdge(START, 'prepare')
    .addEdge('prepare', 'import')
    .addEdge('import', 'evaluate')
    .addEdge('evaluate', END)
    .compile({
      checkpointer: SqliteSaver.fromConnString(join(dir, 'graph.sqlite')),
      interruptAfter: ['prepare'],
    });

  async function seed(thread_id, records, expected) {
    const inputId = await put(records);
    const evalSpecId = await put({
      verifierId: runner.verifierId,
      testSetId: inputId,
      referenceId: await put(expected),
      toolchain,
      compilerArgs: [],
      metric: 'delivered_count',
      aggregation: 'single',
      direction: 'maximize',
      ...(parallel ? { parallelId: runner.parallelId } : {}),
    });
    const conf = { configurable: { thread_id }, durability: 'sync' };
    await graph.invoke(
      { manifestId: await put({ prefix: { inputId, runner }, evalSpecId, skill: 'standard' }) },
      conf,
    );
    return (await graph.getState(conf)).config;
  }
  async function fork(sourceConfig, proposal) {
    assert(sourceConfig.configurable?.checkpoint_id, 'historical checkpoint required');
    const s = await graph.getState(sourceConfig);
    assert.deepEqual(s.next, ['import']);
    const previous = manifest(s.values.manifestId);
    assert.equal(hash(proposal.prefix), hash(previous.prefix), 'executed-prefix drift');
    receipt(s.values.prepareReceipt, 'prepare', previous.prefix);
    const frozen = ({ skill, ...fixed }) => fixed;
    assert.equal(hash(frozen(proposal)), hash(frozen(previous)), 'evaluation or manifest drift');
    assert(allowed.includes(proposal.skill), 'unsupported downstream skill');
    return graph.updateState(s.config, { manifestId: await put(proposal) }, 'prepare');
  }
  function evidence(s) {
    const m = manifest(s.manifestId);
    const candidate = receipt(s.candidateReceipt, 'import');
    assert.equal(candidate.binding.prepareReceipt, s.prepareReceipt);
    assert.equal(candidate.binding.manifestId, s.manifestId);
    receipt(s.prepareReceipt, 'prepare', m.prefix);
    const evaluated = receipt(s.reportReceipt, 'evaluate', {
      manifestId: s.manifestId,
      candidateReceipt: s.candidateReceipt,
    });
    const measured = data(evaluated.output);
    assert.deepEqual(measured.candidatePointer, pointer(candidate.output));
    assert.equal(measured.generatorEnvelopeDigest, hash(candidate.binding));
    assert.equal(measured.evalSpecDigest, m.evalSpecId);
    return {
      delivered: data(candidate.output).delivered.map((x) => x.id),
      mode: candidate.binding.mode,
      artifact: {
        ...pointer(evaluated.output),
        kind: 'eval-report',
        producerAttemptId: s.reportReceipt,
        parents: [pointer(candidate.output)],
        evalReport: measured,
      },
    };
  }
  const compare = (id, a, b) =>
    evaluateEvalGate(
      {
        gateId: 'ticket-import',
        evalSpecDigest: manifest(id).evalSpecId,
        objectiveMetric: 'delivered_count',
        direction: 'maximize',
        minImprovement: 1,
      },
      a.artifact,
      b.artifact,
    );
  return { compare, data, effects, evidence, fork, graph, seed, report, saveReceipt };
}
