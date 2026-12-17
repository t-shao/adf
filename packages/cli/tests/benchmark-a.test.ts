import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import type { EventsResult, InspectRunResult } from '@adf/protocol';
import { expect, it } from 'vitest';
import { startWebServer } from '../src/legacy-entry.js';

const execute = promisify(execFile);
const runner = fileURLToPath(
  new URL('../../../benchmarks/stage3a-benchmark-a-real/run_real_benchmark_a.mjs', import.meta.url),
);
const recovery = fileURLToPath(
  new URL('../../../benchmarks/stage3a-benchmark-a/recover.mjs', import.meta.url),
);

it('[os-candidate] recovers round 3 after four fixed compiler rounds and observes the persisted Web trajectory', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adf-a-'));
  try {
    const original = await execute(process.execPath, [
      runner,
      '--run-fixed',
      '--data-dir',
      dataDir,
    ]);
    const evidence = JSON.parse(original.stdout);
    expect(evidence).toMatchObject({
      mode: 'fixed',
      modelInvoked: false,
      stopReason: 'budget_exhausted',
    });
    expect(evidence.rounds.map((round: { metrics: unknown }) => round.metrics)).toStrictEqual([
      { speedup: 1.1, equivalence_cases: 16 },
      { speedup: 0.95, equivalence_cases: 16 },
      { speedup: 1.35, equivalence_cases: 16 },
      {},
    ]);
    expect(
      evidence.rounds.map((round: { incumbentIteration: number }) => round.incumbentIteration),
    ).toStrictEqual([1, 1, 3, 3]);
    expect(
      evidence.rounds.map((round: { hardGatePassed: boolean }) => round.hardGatePassed),
    ).toStrictEqual([true, true, true, false]);
    expect(evidence.rounds[3].failureCategory).toBe('candidate_compile_error');
    expect(evidence.bestCandidateRef).toStrictEqual(evidence.rounds[2].candidateRef);
    expect(evidence.bestCandidateRef.parents).toContainEqual(
      expect.objectContaining({
        digest: evidence.rounds[1].candidateRef.digest,
      }),
    );
    expect(existsSync(join(dataDir, 'workspaces'))).toBe(true);
    for (const name of ['workspaces', 'staging']) {
      rmSync(join(dataDir, name), { recursive: true, force: true });
      expect(existsSync(join(dataDir, name))).toBe(false);
    }
    // execFile awaited the original host and its Driver exit. A separate host receives
    // only dataDir and runId, not the original source, manifest or winner digest.
    const detached = await execute(process.execPath, [recovery, dataDir, evidence.runId]);
    expect(JSON.parse(detached.stdout)).toStrictEqual({
      bestCandidate: evidence.bestCandidateRef,
      bestReport: evidence.bestReportRef,
      verification: '16 exact numerical equivalence cases passed',
    });
    const cliBin = fileURLToPath(new URL('../dist-archive/legacy-bin.js', import.meta.url));
    const summary = await execute(process.execPath, [
      cliBin,
      'inspect',
      '--data-dir',
      dataDir,
      '--run-id',
      evidence.runId,
    ]);
    expect(summary.stdout).toMatch(/1 \| true \| 1.1 \| .*became incumbent/);
    expect(summary.stdout).toMatch(/3 \| true \| 1.35 \| .*current/);
    expect(summary.stdout).toContain('4 | false | —');
    expect(summary.stdout).toContain('Incumbent: round 3');
    const web = await startWebServer({ dataDir });
    try {
      const origin = `http://127.0.0.1:${web.port}`;
      const headers = {
        'X-ADF-Session-Token': web.sessionToken,
        Origin: origin,
        'Content-Type': 'application/json',
      };
      let rpcId = 0;
      async function call<Result>(method: string, params: Record<string, unknown>) {
        const response = await fetch(`${origin}/api/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
        });
        expect(response.status).toBe(200);
        const payload = (await response.json()) as { result: Result; error?: unknown };
        expect(payload.error).toBeUndefined();
        return payload.result;
      }
      const state = await call<InspectRunResult>('inspect', { runId: evidence.runId });
      const loop = state.trajectory.loops[0]!;
      expect(loop.candidates.map(candidate => candidate.objectiveScore)).toStrictEqual([
        1.1,
        0.95,
        1.35,
        undefined,
      ]);
      expect(loop.incumbent?.candidateRef).toStrictEqual(evidence.bestCandidateRef);
      const failure = loop.candidates[3]!.reportRef.evalReport!;
      expect(failure).toMatchObject({
        hardGatePassed: false,
        failureCategory: 'candidate_compile_error',
        metrics: {},
      });
      expect(failure.metrics).toStrictEqual({});
      const diagnostics = await fetch(`${origin}/api/blobs/${failure.diagnosticsRef!.digest}`, {
        headers,
      });
      expect(diagnostics.status).toBe(200);
      expect(await diagnostics.text()).toMatch(/error:.*(?:unknown type name|expected)/);
      const events = [];
      let cursor = 0;
      for (;;) {
        const page = await call<EventsResult>('events', {
          runId: evidence.runId,
          afterEventSeq: cursor,
          limit: 25,
        });
        events.push(...page.events);
        cursor = page.nextCursor;
        if (!page.hasMore) break;
      }
      const script = await (await fetch(`${origin}/app.js`)).text();
      const logic = script.slice(
        script.indexOf('function recordIncumbentChange('),
        script.indexOf('async function events()'),
      );
      const changes = JSON.parse(
        runInNewContext(
          `
        const incumbentStates = new Map();
        const incumbentChanges = new Map();
        ${logic}
        for (const event of events) recordIncumbentChange(event);
        JSON.stringify([...incumbentChanges.values()]);
      `,
          { events },
        ),
      );
      expect(changes).toHaveLength(1);
      expect(changes[0].map((change: { index: number }) => change.index)).toStrictEqual([0, 2]);
      const render = script.slice(
        script.indexOf('function sameCandidate('),
        script.indexOf('function renderLoop('),
      );
      const labels = JSON.parse(
        runInNewContext(
          `
        const labels = [];
        const incumbentChanges = new Map([[loop.loopActivationId, changes]]);
        function append(_panel, tag, label) {
          if (tag === 'td' && label !== undefined) labels.push(label);
        }
        function format(value) { return value ?? '—'; }
        function button(_panel, label) { if (label === 'Diagnostics') labels.push(label); }
        ${render}
        for (const candidate of loop.candidates) addCandidate({}, loop, candidate);
        JSON.stringify(labels);
      `,
          { loop, changes: changes[0] },
        ),
      );
      expect(labels.filter((label: unknown) => label !== 'Diagnostics')).toStrictEqual([
        1,
        'Passed',
        1.1,
        { equivalence_cases: 16, speedup: 1.1 },
        'Became incumbent',
        2,
        'Passed',
        0.95,
        { equivalence_cases: 16, speedup: 0.95 },
        '—',
        3,
        'Passed',
        1.35,
        { equivalence_cases: 16, speedup: 1.35 },
        'Current incumbent',
        4,
        'Failed',
        '—',
        {},
        '—',
      ]);
      expect(labels.filter((label: string) => label === 'Diagnostics')).toStrictEqual([
        'Diagnostics',
      ]);
    } finally {
      await web.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 120000);

it('[os-agent] runs three offline Codex adapter rounds with actual compiler timing, explicitly labeled mock', async () => {
  const result = await execute(process.execPath, [runner, '--run-mock']);
  const evidence = JSON.parse(result.stdout);
  expect(evidence).toMatchObject({
    mode: 'mock',
    modelInvoked: false,
    stopReason: 'budget_exhausted',
  });
  expect(evidence.rounds).toHaveLength(3);
  for (const round of evidence.rounds) {
    expect(round.hardGatePassed).toBe(true);
    expect(round.metrics.equivalence_cases).toBe(16);
    expect(round.metrics.baselineMs).toBeGreaterThan(0);
    expect(round.metrics.candidateMs).toBeGreaterThan(0);
    expect(round.metrics.speedup).toBe(round.metrics.baselineMs / round.metrics.candidateMs);
  }
}, 120000);
