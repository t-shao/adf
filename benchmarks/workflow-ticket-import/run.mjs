import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  canonicalJson,
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
} from '../../packages/kernel/dist/index.js';
import {
  hostPython,
  hostToolVersion,
  inspectIsolationCapabilities,
} from '../../packages/runtime/dist/index.js';
import { fork, withDriver } from '../gepa-compiler-prompt/adf.mjs';
import { lockDirectory } from '../gepa-compiler-prompt/ledger.mjs';
import { edge, graph } from '../gepa-compiler-prompt/workflow.mjs';
import { digest, get, put } from '../stage3a-benchmark-a-real/host.mjs';

const importer = readFileSync(new URL('import.py', import.meta.url), 'utf8');
const verifier = readFileSync(new URL('verify.py', import.meta.url), 'utf8');
const metric = 'delivered_count';
const json = { kind: 'json' };
const requiredJson = { ...json, required: true };
const report = { kind: 'eval-report' };

const standard = [{ id: 'A', title: 'Print invoice' }, { id: 'B', title: 'Update address' }];
const legacy = { id: 'C', summary: 'Schedule pickup' };
const broken = { id: 'D' };
const required = { A: 'Print invoice', B: 'Update address' };
const cases = [
  {
    name: 'with-legacy',
    input: [...standard, legacy, broken],
    expected: { required, recoverable: { C: 'Schedule pickup' } },
    proposedDelivered: ['A', 'B', 'C'],
    route: 'legacy',
    decision: 'accept',
  },
  {
    name: 'without-legacy',
    input: [...standard, broken],
    expected: { required, recoverable: {} },
    proposedDelivered: ['A', 'B'],
    route: 'standard',
    decision: 'reject',
  },
];

function transform(python, mode, input, output, activationMode) {
  return {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    activationMode,
    inputs: { [input]: requiredJson },
    outputs: { [output]: json },
    outcomes: ['ok'],
    config: {
      executable: python,
      args: ['-I', '-c', importer, mode, `{{input.${input}}}`, `{{output.${output}}}`],
      inputFiles: { [input]: 'input.json' },
      outputSpecs: { [output]: { kind: 'json', relativePath: 'output.json' } },
      successOutcome: 'ok',
    },
  };
}

function makeBundle(python, evalSpecDigest, recoverLegacy) {
  const body = graph(
    'import_batch',
    {
      ...(recoverLegacy ? {
        route: {
          kind: 'exec',
          runner: { id: 'builtin:router', version: 1 },
          activationMode: 'auto',
          inputs: { prepared: requiredJson },
          outputs: {},
          outcomes: ['standard', 'legacy'],
          config: {
            source: { kind: 'json_input', port: 'prepared', path: ['hasLegacy'] },
            rules: [{ op: 'eq', value: true, outcome: 'legacy' }],
            defaultOutcome: 'standard',
            onMissing: 'fail',
          },
        },
      } : {}),
      standard: transform(python, 'standard', 'prepared', 'candidate', 'explicit'),
      ...(recoverLegacy ? {
        legacy: transform(python, 'legacy', 'prepared', 'candidate', 'explicit'),
      } : {}),
      evaluate: {
        kind: 'exec',
        runner: { id: 'shell-evaluator', version: 1 },
        activationMode: 'auto',
        inputs: { candidate: requiredJson },
        outputs: { report },
        outcomes: ['checked'],
        config: {
          candidatePort: 'candidate',
          reportOutputPort: 'report',
          evalSpecDigest,
          passOutcome: 'checked',
          failOutcome: 'checked',
        },
      },
    },
    [
      ...(recoverLegacy ? [
        edge('route', 'standard', 'standard'),
        edge('route', 'legacy', 'legacy'),
        edge('legacy', 'ok', 'evaluate'),
      ] : []),
      edge('standard', 'ok', 'evaluate'),
      edge('evaluate', 'checked', 'done', true),
    ],
    { done: { outputs: { candidate: json, report } } },
    { prepared: requiredJson },
  );
  const bodyDigest = computeGraphDigest(body);
  const root = graph(
    'ticket_import',
    {
      prepare: transform(python, 'prepare', 'source', 'prepared', 'auto'),
      import_batch: {
        kind: 'loop',
        bodyGraphDigest: bodyDigest,
        inputMap: { prepared: 'prepared' },
        carry: {},
        budget: { maxIterations: 1 },
        continueOutcomes: ['done'],
        stopOutcomes: [],
        selection: {
          kind: 'best_evaluated',
          candidateBodyPort: 'candidate',
          reportBodyPort: 'report',
          evalSpecDigest,
          objectiveMetric: metric,
          direction: 'maximize',
          bestCandidateParentPort: 'best',
          bestReportParentPort: 'bestReport',
        },
      },
    },
    [
      edge('prepare', 'ok', 'import_batch'),
      edge('import_batch', 'completed_with_incumbent', 'done', true),
      edge('import_batch', 'target_met', 'done', true),
      edge('import_batch', 'no_valid_candidate', 'bad', true),
    ],
    { done: { outputs: { best: json, bestReport: report } }, bad: { outputs: {} } },
    { source: requiredJson },
  );
  const entry = computeGraphDigest(root);
  const core = { irVersion: 'wf.ir/v1', entry, graphs: { [entry]: root, [bodyDigest]: body } };
  return { ...core, bundleDigest: computeBundleDigest(core) };
}

function prepareCase(testCase, toolchain) {
  const input = canonicalJson(testCase.input);
  const expected = canonicalJson(testCase.expected);
  const manifest = canonicalJson({
    verifierDigest: digest(verifier),
    testSetDigest: digest(input),
    referenceOutputDigest: digest(expected),
    toolchain,
    compilerArgs: [],
    metric,
    direction: 'maximize',
    aggregation: 'single',
  });
  const manifestDigest = digest(manifest);
  return {
    ...testCase,
    input,
    expected,
    manifest,
    manifestDigest,
    baseline: makeBundle(toolchain.verifierExecutable, manifestDigest, false),
    proposed: makeBundle(toolchain.verifierExecutable, manifestDigest, true),
  };
}

const failed = new Set(['attempt_failed', 'compile_failed', 'missing_required_input', 'lineage_mismatch']);

async function wait(call, runId) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const state = await call('inspect', { runId });
    const blocked = state.waitingReasons.some(reason => failed.has(reason.code));
    if (blocked || ['failed', 'cancelled', 'stopped'].includes(state.run.status)) {
      throw new Error(`Import run failed: ${runId}`);
    }
    if (state.run.status === 'completed' || state.waitingReasons.some(reason => reason.code === 'awaiting_submit')) {
      return state;
    }
    await setTimeout(50);
  }
  throw new Error(`Import run did not settle: ${runId}`);
}

async function finish(call, runId, expectedNode, expectedIds, inputs) {
  let state = await wait(call, runId);
  if (state.run.status !== 'completed') {
    const waiting = state.waitingReasons.find(reason => reason.code === 'awaiting_submit');
    assert.equal(waiting.nodeId, expectedNode);
    const preview = await call('preview', {
      mode: 'activation',
      runId,
      targetActivationId: waiting.activationId,
    });
    assert.equal(preview.status, 'compiled');
    await call('submit', {
      runId,
      actorId: 'workflow-ticket-import',
      idempotencyKey: waiting.activationId,
      targetActivationId: waiting.activationId,
      expectedEnvelopeDigest: preview.envelopeDigest,
    });
    state = await wait(call, runId);
  }
  assert.equal(state.run.status, 'completed');
  assert.equal(state.trajectory.completedOutcome, 'done');
  assert.equal(state.trajectory.loops[0].startedIterations, 1);
  assert.deepEqual(
    state.trajectory.attempts
      .filter(attempt => ['standard', 'legacy'].includes(attempt.nodeId))
      .map(attempt => attempt.nodeId),
    [expectedNode],
  );
  const { best, bestReport } = state.outputs;
  const result = JSON.parse((await get(call, best.digest)).toString());
  assert.deepEqual(result.delivered.map(ticket => ticket.id), expectedIds);
  assert.deepEqual(result.quarantined, inputs.filter(ticket => !expectedIds.includes(ticket.id)));
  assert.equal(bestReport.evalReport.hardGatePassed, true);
  assert.equal(bestReport.evalReport.candidatePointer.digest, best.digest);
  assert.deepEqual(bestReport.evalReport.metrics, {
    delivered_count: result.delivered.length,
    quarantined_count: result.quarantined.length,
  });
  return {
    runId,
    route: state.trajectory.attempts.find(attempt => attempt.nodeId === 'route')?.outcome ?? null,
    outputDigest: best.digest,
    reportDigest: bestReport.digest,
    ...result,
  };
}

async function compareCase(call, trial) {
  const sourceRunId = `${trial.name}-source`;
  const baselineRunId = `${trial.name}-baseline`;
  const proposedRunId = `${trial.name}-proposed`;
  for (const bytes of [trial.input, trial.expected, verifier, trial.manifest]) await put(call, bytes);
  await call('run', {
    runId: sourceRunId,
    idempotencyKey: sourceRunId,
    runMode: 'debug',
    bundle: trial.baseline,
    parameters: {},
    entryArtifacts: {
      source: {
        id: 'source',
        version: 1,
        digest: digest(trial.input),
        kind: 'json',
        producerAttemptId: null,
        parents: [],
      },
    },
  });
  const source = await wait(call, sourceRunId);
  const checkpoint = Object.values(source.checkpoints).find(point => point.completedNodeId === 'prepare');
  assert(checkpoint?.resumable);
  assert.deepEqual(checkpoint.nextTarget, { kind: 'node', nodeId: 'import_batch' });
  assert.deepEqual(source.trajectory.attempts.map(attempt => attempt.nodeId), ['prepare']);

  const proposal = {
    proposalId: trial.name,
    baselineBundleDigest: trial.baseline.bundleDigest,
    proposedBundleDigest: trial.proposed.bundleDigest,
    targetChangeSummary: 'Route old-format tickets through a compatibility mapping',
    evidenceRunIds: [],
    evalSpecDigest: trial.manifestDigest,
  };
  const proposalDigest = await put(call, canonicalJson(proposal));
  const experimentSpecDigest = await put(call, canonicalJson({
    experimentId: trial.name,
    sourceRunId,
    sourceCheckpointId: checkpoint.checkpointId,
    sourceEventSeq: checkpoint.sourceEventSeq,
    sourceBundleDigest: checkpoint.sourceBundleDigest,
    targetLoopPath: [],
    targetLoopNodeId: 'import_batch',
    evalSpecManifestDigest: trial.manifestDigest,
    permissionPolicyDigest: computeCanonicalDigest({ trustedExecution: true }),
    reportSelectionPolicy: 'final_incumbent_fresh_only',
    proposalRef: { proposalId: trial.name, blobDigest: proposalDigest },
    evalGateSpec: {
      gateId: metric,
      evalSpecDigest: trial.manifestDigest,
      objectiveMetric: metric,
      direction: 'maximize',
      minImprovement: 1,
    },
  }));
  await fork(call, sourceRunId, checkpoint, baselineRunId, trial.baseline, { experimentSpecDigest });
  await fork(call, sourceRunId, checkpoint, proposedRunId, trial.proposed, {
    experimentSpecDigest,
    proposalId: trial.name,
  });
  const inputs = JSON.parse(trial.input);
  const baseline = await finish(call, baselineRunId, 'standard', ['A', 'B'], inputs);
  const proposed = await finish(call, proposedRunId, trial.route, trial.proposedDelivered, inputs);
  assert.equal(baseline.route, null);
  assert.equal(proposed.route, trial.route);
  const params = { experimentSpecDigest, baselineRunId, proposedRunId };
  const comparison = await call('compare', params);
  assert.equal(comparison.comparable, true, JSON.stringify(comparison.reasons));
  assert.equal(comparison.verdict.decision, trial.decision);
  assert.equal(comparison.verdict.delta, proposed.delivered.length - baseline.delivered.length);
  assert.equal((await call('inspect', { runId: sourceRunId })).headEventSeq, source.headEventSeq);
  return {
    name: trial.name,
    sourceRunId,
    sourceHeadEventSeq: source.headEventSeq,
    checkpointId: checkpoint.checkpointId,
    inputDigest: digest(trial.input),
    proposal,
    proposalDigest,
    params,
    baseline,
    proposed,
    comparison,
  };
}

async function run(directory) {
  const isolation = inspectIsolationCapabilities();
  assert(
    !isolation.unisolated.selected && isolation.agent.available && isolation.candidate.available,
    'Strict OS isolation unavailable',
  );
  const python = hostPython();
  const toolchain = { version: hostToolVersion(python), verifierExecutable: python };
  const trials = cases.map(testCase => prepareCase(testCase, toolchain));
  const host = { dataDir: directory, clientName: 'workflow-ticket-import', verifierDigest: digest(verifier) };
  const results = await withDriver(host, trials.flatMap(trial => [trial.baseline, trial.proposed]), async call => {
    const results = [];
    for (const trial of trials) results.push(await compareCase(call, trial));
    return results;
  });
  await withDriver(host, [], async call => {
    for (const result of results) {
      assert.deepEqual(await call('compare', result.params), result.comparison);
      assert.equal((await call('inspect', { runId: result.sourceRunId })).headEventSeq, result.sourceHeadEventSeq);
      assert.equal((await get(call, result.proposalDigest)).toString(), canonicalJson(result.proposal));
      for (const side of [result.baseline, result.proposed]) {
        await get(call, side.outputDigest);
        await get(call, side.reportDigest);
      }
    }
  });
  return { mode: 'real-runtime', modelCalls: 0, isolation, toolchain, cases: results, restartVerified: true };
}

const { values } = parseArgs({ options: { 'state-dir': { type: 'string' }, out: { type: 'string' } } });
if (!values['state-dir'] || !values.out) throw new Error('Use --state-dir and --out');
const directory = resolve(values['state-dir']);
mkdirSync(directory, { mode: 0o700, recursive: true });
const state = lstatSync(directory);
assert(state.isDirectory() && state.uid === process.getuid() && (state.mode & 0o077) === 0,
  'Use a private state directory owned by the experiment user');
const unlock = lockDirectory(directory);
try {
  const json = JSON.stringify(await run(directory), null, 2) + '\n';
  writeFileSync(values.out, json, { mode: 0o600 });
} finally {
  unlock();
}
