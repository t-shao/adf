import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  canonicalJson,
  computeBundleDigest,
  computeGraphDigest,
} from '../../packages/kernel/dist/index.js';
import { digest } from '../stage3a-benchmark-a-real/host.mjs';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
export const source = read('../stage2a-compiler-host/kernel.cpp');
export const sourceDigest = digest(source);
export const metric = 'speedup';
export const minImprovement = 0.05;
export const timeoutMs = 600_000;
export const flags = Object.freeze(['-O2', '-std=c++17']);

// Benchmark A's instruction, with the prior-input name aligned to C's only input.
export const baselinePrompt =
  'Optimize the numerical C++ kernel below. Preserve its C ABI and exact numerical equivalence. If draft is readable in the workspace, improve upon it; otherwise optimize the supplied baseline source. Return only complete C++ source in the final message, without Markdown fences.';

const file = { kind: 'file' };
const requiredFile = { ...file, required: true };
const report = { kind: 'eval-report' };
export const edge = (from, outcome, target, exit = false) => ({
  id: `${from}:${outcome}`,
  from,
  outcome,
  to: exit ? { kind: 'graph_outcome', outcome: target } : { kind: 'node', nodeId: target },
});

export function graph(id, nodes, edges, outcomes, inputs) {
  return { id, version: 1, inputs, outcomes, entryNodeId: Object.keys(nodes)[0], nodes, edges };
}

function copy(input, output, explicit = false) {
  return {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    activationMode: explicit ? 'explicit' : 'auto',
    inputs: { [input]: requiredFile },
    outputs: { [output]: file },
    outcomes: ['ok'],
    config: {
      executable: realpathSync('/bin/cp'),
      args: [`{{input.${input}}}`, `{{output.${output}}}`],
      inputFiles: { [input]: 'input' },
      outputSpecs: { [output]: { kind: 'file', relativePath: 'output' } },
      successOutcome: 'ok',
    },
  };
}

export function checkPrompt(prompt) {
  if (
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    Buffer.byteLength(prompt) > 16_384 ||
    prompt.includes('\0') ||
    Buffer.from(prompt).toString() !== prompt
  ) {
    throw new Error('Expected a nonempty UTF-8 Prompt of at most 16 KiB');
  }
  return prompt;
}

function generator(executable, model, prompt) {
  return {
    kind: 'exec',
    runner: { id: 'codex', version: 1 },
    activationMode: 'explicit',
    inputs: { draft: requiredFile },
    outputs: { candidate: file },
    outcomes: ['ok'],
    config: {
      executable,
      model,
      promptRef: { id: 'candidate-prompt', version: 1, digest: digest(checkPrompt(prompt)) },
      sandbox: 'read-only',
      stdinInputs: ['draft'],
      outputSpecs: { candidate: { kind: 'file', fromLastMessage: true } },
      successOutcome: 'ok',
      timeoutMs,
    },
  };
}

export function nativeCompilerNodes(manifest, settings, prompt) {
  return {
    prepareBaseline: copy('source', 'baseline'),
    generate: generator(settings.executable, settings.model, prompt),
    evaluate: {
      kind: 'exec',
      runner: { id: 'shell-evaluator', version: 1 },
      inputs: { candidate: requiredFile },
      outputs: { report },
      outcomes: ['ok'],
      config: {
        candidatePort: 'candidate', reportOutputPort: 'report', evalSpecDigest: manifest,
        passOutcome: 'ok', failOutcome: 'ok',
      },
    },
    consumeWinner: copy('best', 'consumed'),
  };
}

// The Benchmark B topology and B quiescence point; only C's asset changes within a cohort.
export function buildWorkflow(manifest, settings, prompt) {
  const body = graph(
    'body',
    {
      A: copy('baseline', 'analysis', true),
      B: copy('analysis', 'draft'),
      C: generator(settings.executable, settings.model, prompt),
      evaluate: {
        kind: 'exec',
        runner: { id: 'shell-evaluator', version: 1 },
        inputs: { candidate: requiredFile },
        outputs: { report },
        outcomes: ['ok'],
        config: {
          candidatePort: 'candidate',
          reportOutputPort: 'report',
          evalSpecDigest: manifest,
          passOutcome: 'ok',
          failOutcome: 'ok',
        },
      },
    },
    [
      edge('A', 'ok', 'B'),
      edge('B', 'ok', 'C'),
      edge('C', 'ok', 'evaluate'),
      edge('evaluate', 'ok', 'again', true),
    ],
    { again: { outputs: { candidate: file, report } } },
    { baseline: requiredFile },
  );
  const bodyGraphDigest = computeGraphDigest(body);
  const root = graph(
    'root',
    {
      prepare_baseline: copy('source', 'baseline'),
      search: {
        kind: 'loop',
        bodyGraphDigest,
        inputMap: { baseline: 'baseline' },
        carry: {},
        budget: { maxIterations: 1 },
        continueOutcomes: ['again'],
        stopOutcomes: [],
        selection: {
          kind: 'best_evaluated',
          candidateBodyPort: 'candidate',
          reportBodyPort: 'report',
          evalSpecDigest: manifest,
          objectiveMetric: metric,
          direction: 'maximize',
          bestCandidateParentPort: 'best',
          bestReportParentPort: 'bestReport',
        },
      },
      consume_winner: copy('best', 'consumed'),
    },
    [
      edge('prepare_baseline', 'ok', 'search'),
      edge('search', 'completed_with_incumbent', 'consume_winner'),
      edge('search', 'target_met', 'consume_winner'),
      edge('search', 'no_valid_candidate', 'bad', true),
      edge('consume_winner', 'ok', 'done', true),
    ],
    { done: { outputs: { best: file, bestReport: report, consumed: file } }, bad: { outputs: {} } },
    { source: requiredFile },
  );
  const entry = computeGraphDigest(root);
  const core = { irVersion: 'wf.ir/v1', entry, graphs: { [entry]: root, [bodyGraphDigest]: body } };
  return { ...core, bundleDigest: computeBundleDigest(core) };
}

function replaceExactlyOnce(content, before, after) {
  if (content.split(before).length !== 2) {
    throw new Error('Benchmark A verifier changed; review the sample extraction hook');
  }
  return content.replace(before, after);
}

export function timedVerifier() {
  const verifier = read('../stage3a-benchmark-a-real/verify.py');
  // Preserve A's build, exactness gate, checksum check, sample ordering and median; expose
  // the measurements through the existing finite-number metrics contract.
  const sampled = replaceExactlyOnce(
    verifier,
    'return {"baselineMs": baseline_ms, "candidateMs": candidate_ms,\n            "speedup": baseline_ms / candidate_ms}',
    `return {"baselineMs": baseline_ms, "candidateMs": candidate_ms,
            "speedup": baseline_ms / candidate_ms,
            "performance_checksum": int(baseline_result.stdout.strip()),
            **{f"baseline_ms_{index}": sample for index, sample in enumerate(baseline_samples, 1)},
            **{f"candidate_ms_{index}": sample for index, sample in enumerate(candidate_samples, 1)}}`,
  );
  const keptEquivalence = replaceExactlyOnce(
    sampled,
    'return failure("correctness_failed", "Performance workload checksum mismatch or execution failure")',
    `report = failure("correctness_failed", "Performance workload checksum mismatch or execution failure")
            report["metrics"]["equivalence_cases"] = 16
            return report`,
  );
  return replaceExactlyOnce(
    keptEquivalence,
    'return failure("correctness_failed", verified.stdout + verified.stderr)',
    String.raw`import re
        report = failure("correctness_failed", verified.stdout + verified.stderr)
        mismatch = re.fullmatch(r"Mismatch at (\\d+) x (\\d+) row (\\d+)\\n", verified.stderr)
        if mismatch:
            rows, columns, row = map(int, mismatch.groups())
            report["metrics"].update(failed_rows=rows, failed_columns=columns, failed_row=row)
        return report`,
  );
}

export function holdoutCases() {
  const harness = read('./holdout.cpp');
  const sizes = name => {
    const match = harness.match(
      new RegExp(`constexpr int ${name}_cases\\[\\] = \\{([0-9, ]+)\\};`),
    );
    if (!match) throw new Error('Acceptance case list is missing');
    return match[1].split(',').map(Number);
  };
  const rows = sizes('row');
  const columns = sizes('column');
  if (rows.length !== 4 || columns.length !== 4) throw new Error('Expected 16 acceptance cases');
  return rows.flatMap(row => columns.map(column => ({ rows: row, columns: column })));
}

function workload(toolchain, testSet, verifier, expected, aggregation) {
  const manifest = canonicalJson({
    verifierDigest: digest(verifier),
    testSetDigest: digest(testSet),
    referenceOutputDigest: digest(expected),
    toolchain,
    compilerArgs: aggregation === 'synthetic_fixture' ? [] : flags,
    metric,
    direction: 'maximize',
    aggregation,
  });
  return { manifest, digest: digest(manifest), verifier, testSet, expected };
}

export function freezeWorkloads(toolchain, fixtureVerifier) {
  const devHarness = read('../stage3a-benchmark-a-real/harness.cpp');
  const heldHarness = read('./holdout.cpp');
  if (fixtureVerifier !== undefined) {
    const frozen = harness =>
      workload(
        toolchain,
        JSON.stringify({ harness, allowed: [1, 2, 3] }),
        fixtureVerifier,
        '[]',
        'synthetic_fixture',
      );
    return { dev: frozen(devHarness), holdout: frozen(heldHarness) };
  }
  const verifier = timedVerifier();
  const expected = '16 exact numerical equivalence cases passed';
  const frozen = harness =>
    workload(
      toolchain,
      canonicalJson({
        compiler: toolchain.compilerExecutable,
        mode: 'real',
        baseline: source,
        harness,
      }),
      verifier,
      expected,
      'median_wall_clock_5',
    );
  return { dev: frozen(devHarness), holdout: frozen(heldHarness) };
}

export const experimentPath = file => fileURLToPath(new URL(file, import.meta.url));
