import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalJson, computeCanonicalDigest } from '../../packages/kernel/dist/index.js';
import { hostCompiler, hostPython, hostToolVersion } from '../../packages/runtime/dist/index.js';
import { advanceRounds, connect, digest, get, put, readEvents } from './host.mjs';
import { workflow } from './workflow.mjs';

const { values } = parseArgs({
  options: {
    'run-real-codex': { type: 'boolean' },
    'run-mock': { type: 'boolean' },
    'run-fixed': { type: 'boolean' },
    'data-dir': { type: 'string' },
    out: { type: 'string' },
  },
});
const modes = ['run-real-codex', 'run-mock', 'run-fixed'].filter(mode => values[mode]);
assert.equal(modes.length, 1, 'Explicitly choose one execution mode');
const real = values['run-real-codex'] === true;
const fixed = values['run-fixed'] === true;
const mode = real ? 'real' : fixed ? 'fixed' : 'mock';
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'adf-benchmark-a-')));
const dataDir = values['data-dir'] ?? join(directory, 'data');
const source = readFileSync(
  new URL('../stage2a-compiler-host/kernel.cpp', import.meta.url),
  'utf8',
);
const verifier = readFileSync(new URL('./verify.py', import.meta.url), 'utf8');
const compiler = hostCompiler();
const testSet = JSON.stringify({
  compiler,
  mode,
  baseline: source,
  harness: readFileSync(new URL('./harness.cpp', import.meta.url), 'utf8'),
  ...(fixed ? { scores: { '// C1': 1.1, '// C2': 0.95, '// C3': 1.35 } } : {}),
});
const expected = '16 exact numerical equivalence cases passed';
const manifest = canonicalJson({
  verifierDigest: digest(verifier),
  testSetDigest: digest(testSet),
  referenceOutputDigest: digest(expected),
  toolchain: {
    version: hostToolVersion(compiler),
    verifierExecutable: hostPython(), compilerExecutable: compiler,
    compilerRealPath: realpathSync(compiler),
  },
  compilerArgs: ['-O2', '-std=c++17'],
  metric: 'speedup',
  direction: 'maximize',
  aggregation: fixed ? 'fixed_fixture' : 'median_wall_clock_5',
});

function generator() {
  if (fixed) {
    return {
      runner: { id: 'shell-exec', version: 1 },
      config: {
        executable: hostPython(),
        args: [
          '-c',
          [
            'from pathlib import Path',
            'import sys',
            'source, previous, output = map(Path, sys.argv[1:])',
            'marker = previous.read_text().splitlines()[0]',
            'round = int(marker[-1]) + 1 if marker.startswith("// C") else 1',
            'output.write_text(f"// C{round}\\n" + (source.read_text() if round < 4 else "invalid C++\\n"))',
          ].join('\n'),
          '{{input.source}}',
          '{{input.previous}}',
          '{{output.candidate}}',
        ],
        inputFiles: { source: 'source.cpp', previous: 'previous.cpp' },
        outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate.cpp' } },
        successOutcome: 'ok',
      },
    };
  }
  const executable = real
    ? realpathSync(
        process.env.ADF_CODEX_EXECUTABLE ??
          execFileSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).trim(),
      )
    : join(directory, 'fake-codex');
  if (!real) {
    writeFileSync(
      executable,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli mock"; exit 0; fi',
        'while [ "$1" != "-o" ]; do shift; done',
        'cp source.cpp "$2"',
      ].join('\n') + '\n',
      { mode: 0o700 },
    );
  }
  return {
    runner: { id: 'codex', version: 1 },
    config: {
      executable,
      sandbox: 'workspace-write',
      instructions:
        'Optimize the numerical C++ kernel below. Preserve its C ABI and exact numerical equivalence. If previous.cpp is readable in the workspace, improve upon it; otherwise optimize the supplied baseline source. Return only complete C++ source in the final message, without Markdown fences.',
      promptRef: { id: 'kernel-source', version: 1, digest: digest(source) },
      inputFiles: { source: 'source.cpp', previous: 'previous.cpp' },
      outputSpecs: { candidate: { kind: 'file', fromLastMessage: true } },
      successOutcome: 'ok',
      timeoutMs: 600000,
      ...(real && process.env.ADF_CODEX_MODEL ? { model: process.env.ADF_CODEX_MODEL } : {}),
    },
  };
}

async function run() {
  const maxIterations = fixed ? 4 : 3;
  const generate = generator();
  const bundle = workflow(generate, digest(manifest), maxIterations);
  const credentials = fixed
    ? {}
    : real
      ? {
          ...(process.env.CODEX_HOME ? { CODEX_HOME: realpathSync(process.env.CODEX_HOME) } : {}),
          ...(process.env.OPENAI_API_KEY ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}),
        }
      : { OPENAI_API_KEY: 'offline-fixture' };
  if (real) assert(Object.keys(credentials).length, 'Supply explicit Codex credentials');
  const policyPath = join(directory, 'policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      trustedExecution: Object.values(bundle.graphs).flatMap(graph =>
        Object.values(graph.nodes)
          .filter(node => node.kind === 'exec')
          .map(node => ({ runner: node.runner, nodeDigest: computeCanonicalDigest(node) })),
      ),
      trustedEvaluators: [digest(verifier)],
      debugCredentials: { codex: credentials },
    }),
    { mode: 0o600 },
  );
  const args = ['--policy', policyPath];
  if (!fixed) args.push('--codex-executable', generate.config.executable);
  const { call, close } = await connect(dataDir, args);
  try {
    for (const content of [source, verifier, testSet, expected, manifest]) await put(call, content);
    const runId = 'benchmark-a';
    const input = {
      id: 'source',
      version: 1,
      digest: digest(source),
      kind: 'file',
      producerAttemptId: null,
      parents: [],
    };
    await call('run', {
      runId,
      idempotencyKey: runId,
      runMode: 'debug',
      bundle,
      parameters: {},
      entryArtifacts: { source: input },
    });
    const { state, previews } = await advanceRounds(call, runId, maxIterations);
    const loop = state.trajectory.loops[0];
    assert.equal(loop.stopReason, 'budget_exhausted');
    assert.equal(loop.candidates.length, maxIterations);
    const recorded = (await readEvents(call, runId)).filter(
      event =>
        event.kind === 'LoopCandidateRecorded' && event.loopActivationId === loop.loopActivationId,
    );
    assert.equal(recorded.length, maxIterations);
    let winner = null;
    let incumbentIndex = null;
    const rounds = loop.candidates.map((candidate, index) => {
      const evaluation = candidate.reportRef.evalReport;
      assert.equal(evaluation.generatorEnvelopeDigest, previews[index]);
      if (evaluation.hardGatePassed) {
        assert.equal(evaluation.metrics.equivalence_cases, 16);
        if (!fixed)
          assert.equal(
            evaluation.metrics.speedup,
            evaluation.metrics.baselineMs / evaluation.metrics.candidateMs,
          );
        assert(Number.isFinite(candidate.objectiveScore));
        if (!winner || candidate.objectiveScore > winner.objectiveScore) {
          winner = candidate;
          incumbentIndex = index;
        }
      }
      assert.deepEqual(recorded[index].candidate, candidate);
      assert.equal(recorded[index].nextIncumbentIndex, incumbentIndex);
      return {
        iteration: candidate.iteration,
        candidateRef: candidate.candidateRef,
        reportDigest: candidate.reportRef.digest,
        metrics: evaluation.metrics,
        hardGatePassed: evaluation.hardGatePassed,
        failureCategory: evaluation.failureCategory,
        incumbentIteration: winner?.iteration ?? null,
      };
    });
    if (!winner) {
      const failures = loop.candidates.map(candidate => {
        const report = candidate.reportRef.evalReport;
        return {
          iteration: candidate.iteration,
          failureCategory: report.failureCategory,
          diagnosticsDigest: report.diagnosticsRef?.digest,
        };
      });
      // Only the fixed/mock fixtures may include compiler diagnostic text in CI.
      // Real model-produced candidate diagnostics remain in CAS.
      if (!real) {
        const diagnostic = failures.find(failure => failure.diagnosticsDigest)?.diagnosticsDigest;
        if (diagnostic) {
          try {
            const bytes = await get(call, diagnostic);
            console.error('Benchmark A fixture diagnostic:', bytes.subarray(0, 2048).toString('utf8'));
          } catch {
            // Preserve the original benchmark failure and its CAS attribution.
          }
        }
      }
      assert(
        winner,
        `No valid candidate; compiler=${compiler}; realPath=${realpathSync(compiler)}; failures=${JSON.stringify(failures)}`,
      );
    }
    assert.deepEqual(loop.incumbent, winner);
    assert.deepEqual(state.outputs.bestCandidate, winner.candidateRef);
    assert.deepEqual(state.outputs.bestReport, winner.reportRef);
    const evidence = {
      mode,
      modelInvoked: real,
      runId,
      evalSpecDigest: digest(manifest),
      sourceDigest: input.digest,
      stopReason: loop.stopReason,
      rounds,
      bestCandidateRef: winner.candidateRef,
      bestReportRef: winner.reportRef,
    };
    const json = JSON.stringify(evidence, null, 2);
    const out = values.out ?? (real ? 'evidence.redacted.json' : undefined);
    if (out) writeFileSync(out, json + '\n', { mode: 0o600 });
    console.log(json);
  } finally {
    await close();
  }
}

try {
  await run();
} finally {
  rmSync(directory, { recursive: true, force: true });
}
