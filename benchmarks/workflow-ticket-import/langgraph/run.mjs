import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflow } from './workflow.mjs';
import { FileLock } from '../../../packages/runtime/dist/storage/owner-lock.js';

const [phase, stateDir, flag] = process.argv.slice(2);
const parallel = flag === '--parallel-validation';
assert(flag === undefined || parallel, 'unknown option');
assert(stateDir && isAbsolute(stateDir), 'use a fresh absolute state directory');
assert.equal(process.env.LANGSMITH_TRACING, 'false', 'run with LANGSMITH_TRACING=false');
assert.equal(process.env.LANGCHAIN_TRACING_V2, 'false', 'run with LANGCHAIN_TRACING_V2=false');
const dir = resolve(stateDir);
const save = (key, value) =>
  writeFileSync(join(dir, `${key}.json`), JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
const load = (key) => JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8'));
const standard = [
  { id: 'A', title: 'Print invoice' },
  { id: 'B', title: 'Update address' },
];
const legacy = { id: 'C', summary: 'Schedule pickup' };
const broken = { id: 'D' };
const cases = [
  {
    name: 'with-legacy',
    raw: [...standard, legacy, broken],
    recoverable: { C: 'Schedule pickup' },
    delivered: ['A', 'B', 'C'],
    mode: 'legacy',
    decision: 'accept',
  },
  {
    name: 'without-legacy',
    raw: [...standard, broken],
    recoverable: {},
    delivered: ['A', 'B'],
    mode: 'standard',
    decision: 'reject',
  },
];
const phases = ['seed', 'branch', 'verify'];
function requirePrivateDirectory() {
  const stat = lstatSync(dir);
  assert(
    stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
    'state directory must be private',
  );
}

if (phase === 'run' || phase === 'resume') {
  if (phase === 'run') mkdirSync(dir, { mode: 0o700 });
  requirePrivateDirectory();
  if (phase === 'resume') {
    assert(existsSync(join(dir, 'ticket-import.json')), 'not a ticket-import run directory. Use a new state directory.');
  }
  const lock = FileLock.tryAcquire(join(dir, 'ticket-import.lock'));
  assert(lock, 'state directory already has an active owner');
  try {
    if (phase === 'run') save('ticket-import', { workflow: 'ticket-import', parallel });
    else {
      assert.deepEqual(
        load('ticket-import'),
        { workflow: 'ticket-import', parallel },
        'resume requires the same workflow and parallel-validation setting',
      );
    }
    const app = await workflow(dir, { parallel });
    const config = { configurable: { thread_id: 'ticket-import' }, durability: 'sync' };
    if (phase === 'run') {
      const expected = {
        required: Object.fromEntries(standard.map((ticket) => [ticket.id, ticket.title])),
        recoverable: { C: legacy.summary },
      };
      await app.seed('ticket-import', [...standard, legacy, broken], expected);
    }
    const snapshot = await app.graph.getState(config);
    assert(
      snapshot.values.manifestId && snapshot.values.prepareReceipt,
      'no committed preparation checkpoint; start a new run in a fresh directory',
    );
    const values = snapshot.next.length ? await app.graph.invoke(null, config) : snapshot.values;
    const result = app.evidence(values);
    assert.equal(result.artifact.evalReport.hardGatePassed, true, 'ticket validation failed');
    const report = {
      delivered: result.delivered,
      hardGatePassed: result.artifact.evalReport.hardGatePassed,
      metrics: result.artifact.evalReport.metrics,
      reportReceipt: values.reportReceipt,
    };
    if (existsSync(join(dir, 'report.json'))) assert.deepEqual(report, load('report'));
    else save('report', report);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    lock.release();
  }
} else if (phase === 'all') {
  mkdirSync(dir, { mode: 0o700 });
  const processes = phases.map((child) => {
    const p = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), child, dir, ...(parallel ? [flag] : [])],
      { encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(p.status, 0, p.stderr || p.error?.message || p.stdout);
    assert.equal(p.signal, null);
    return { phase: child, pid: p.pid };
  });
  assert.equal(new Set(processes.map((x) => x.pid)).size, processes.length);
  const result = { processes, ...load('result') };
  save('report', result);
  console.log(JSON.stringify(result, null, 2));
} else {
  assert(phases.includes(phase));
  requirePrivateDirectory();
  const app = await workflow(dir, { parallel });
  if (phase === 'seed') {
    const sources = [];
    for (const t of cases) {
      sources.push(
        await app.seed(t.name, t.raw, {
          required: Object.fromEntries(standard.map((x) => [x.id, x.title])),
          recoverable: t.recoverable,
        }),
      );
    }
    assert.deepEqual(
      app.effects.map((x) => x.step),
      ['prepare', 'prepare'],
    );
    save('source', sources);
  } else if (phase === 'branch') {
    const sources = load('source');
    const records = [];
    for (const [i, t] of cases.entries()) {
      const source = sources[i],
        snapshot = await app.graph.getState(source);
      const state = snapshot.values;
      const manifest = app.data(state.manifestId);
      const current = { configurable: { thread_id: t.name } };
      const history = async () => {
        const ids = [];
        for await (const cp of app.graph.getStateHistory(current))
          ids.push(cp.config.configurable.checkpoint_id);
        return ids;
      };
      const before = await history();
      await assert.rejects(
        app.fork(source, { ...manifest, prefix: { ...manifest.prefix, inputId: 'different' } }),
        /executed-prefix drift/,
      );
      await assert.rejects(
        app.fork(source, { ...manifest, evalSpecId: 'different' }),
        /evaluation or manifest drift/,
      );
      assert.deepEqual(await history(), before);
      const branches = [];
      for (const skill of ['standard', 'legacy-if-present']) {
        const anchor = await app.fork(source, { ...manifest, skill });
        const values = await app.graph.invoke(null, { ...anchor, durability: 'sync' });
        assert.equal(values.prepareReceipt, state.prepareReceipt);
        const terminal = await app.graph.getState(current);
        assert.deepEqual(terminal.next, []);
        assert.deepEqual(terminal.values, values);
        branches.push({
          anchor,
          terminal: terminal.config,
          values,
          evidence: app.evidence(values),
        });
      }
      assert.notEqual(
        branches[0].anchor.configurable.checkpoint_id,
        branches[1].anchor.configurable.checkpoint_id,
      );
      assert.deepEqual((await app.graph.getState(source)).values, state);
      const [a, b] = branches;
      assert.deepEqual(a.evidence.delivered, ['A', 'B']);
      assert.deepEqual(b.evidence.delivered, t.delivered);
      if (parallel) {
        for (const arm of branches) {
          const { maxActiveVerifiers, events, ...checks } =
            arm.evidence.artifact.evalReport.validation;
          assert(maxActiveVerifiers >= 2, 'independent verifier subprocess calls must overlap');
          assert.equal(events.filter((e) => e === 'barrier').length, 1);
          assert.equal(events.at(-1), 'barrier');
          assert.deepEqual(checks, {
            full: true,
            cohorts: t.recoverable.C
              ? { quarantine: true, recoverable: true, required: true }
              : { quarantine: true, required: true },
          });
        }
      }
      assert.equal(b.evidence.mode, t.mode);
      const verdict = app.compare(state.manifestId, a.evidence, b.evidence);
      assert.equal(verdict.decision, t.decision);
      records.push({ name: t.name, source, state, branches, verdict });
    }
    assert.deepEqual(
      app.effects.map((x) => x.step),
      Array.from({ length: 4 }, () => ['import', 'evaluate']).flat(),
    );
    save('branches', records);
  } else {
    const records = load('branches');
    for (const r of records) {
      const source = await app.graph.getState(r.source);
      assert.deepEqual(source.next, ['import']);
      assert.deepEqual(source.values, r.state);
      const restored = [];
      for (const b of r.branches) {
        const cp = await app.graph.getState(b.terminal);
        assert.deepEqual(cp.next, []);
        assert.deepEqual(cp.values, b.values);
        const evidence = app.evidence(cp.values);
        assert.deepEqual(evidence, b.evidence);
        restored.push(evidence);
      }
      assert.deepEqual(app.compare(source.values.manifestId, ...restored), r.verdict);
    }
    assert.deepEqual(app.effects, []);
    // Independent negative control: trust neither candidate nor its claimed score.
    const { state, branches } = records[0];
    const candidateReceipt = await app.saveReceipt(
      'import',
      {
        prepareReceipt: state.prepareReceipt,
        manifestId: state.manifestId,
        mode: 'standard',
      },
      { delivered: [...standard, { id: 'D', title: 'bad' }], quarantined: [legacy] },
    );
    const payload = await app.report(app.data(state.manifestId), candidateReceipt);
    assert.equal(payload.hardGatePassed, false);
    const reportReceipt = await app.saveReceipt(
      'evaluate',
      { manifestId: state.manifestId, candidateReceipt },
      payload,
    );
    const bad = app.evidence({ ...state, candidateReceipt, reportReceipt });
    const rejected = app.compare(state.manifestId, branches[0].evidence, bad);
    assert.equal(rejected.reasonCode, 'proposed_hard_gate_failed');
    save('result', {
      cases: records.map((r) => ({
        name: r.name,
        checkpoint: r.source.configurable.checkpoint_id,
        verdict: r.verdict,
        preparedReceipt: r.state.prepareReceipt,
        prefixDriftRejectedBeforeWrite: true,
        evalDriftRejectedBeforeWrite: true,
        branches: r.branches.map((b) => ({
          checkpoint: b.terminal.configurable.checkpoint_id,
          fork: b.anchor.configurable.checkpoint_id,
          reportReceipt: b.values.reportReceipt,
          delivered: b.evidence.delivered,
          mode: b.evidence.mode,
          ...(parallel ? { parallelEvidence: b.evidence.artifact.evalReport.validation } : {}),
        })),
      })),
      parallelValidation: parallel,
      preparedExactlyOncePerCase: true,
      verificationExecutedGraphNodes: 0,
      unsafeImportControl: rejected.reasonCode,
    });
  }
}
