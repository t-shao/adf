import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { EvolutionProposal } from '@adf/experiment';
import { computeEnvelopeDiff } from '@adf/plugin-sdk';
import type { CompareResult, InspectRunResult, PreviewResult } from '@adf/protocol';
import type { ControlledExperimentSpec } from '@adf/runtime';
import { requireAgentIsolation, hostPython as testPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import {
  type AssetRef,
  applyEvents,
  canonicalJson,
  computeCanonicalDigest,
  projectTrajectory,
  projectWaitingReasons,
  type RunCheckpoint,
  resolveGraphOutputs,
  type WorkflowBundle,
} from '../../kernel/src/index.js';
import {
  FIXTURE_ISOLATION,
  fixtureHostEnabled,
  registerNumericVerifier,
  registerOfflineAgent,
} from '../../runtime/tests/fixtures/offline-host.js';
import { benchmarkBWorkflow } from './fixtures/benchmark-b-workflow.js';
import { digest, policyFile, publicDriver } from './fixtures/public-driver.js';

type Driver = Awaited<ReturnType<typeof publicDriver>>;
const verifier = [
  'import json, pathlib, sys',
  'candidate, tests, expected, output = map(pathlib.Path, sys.argv[1:5])',
  'score = int(candidate.read_text())',
  'passed = score in json.loads(tests.read_text())',
  'output.write_text(json.dumps({"hardGatePassed":passed,"metrics":{"score":score} if passed else {}}))',
].join('\n');

function workspaceSnapshot(path: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(path, { withFileTypes: true, recursive: true }).map(entry => {
      const absolute = join(entry.parentPath, entry.name);
      return [
        absolute.slice(path.length),
        entry.isDirectory() ? 'directory' : digest(readFileSync(absolute)),
      ];
    }),
  );
}

async function replay(driver: Driver, state: InspectRunResult) {
  const events = await driver.events(state.run.runId);
  const facts = applyEvents(null, JSON.parse(JSON.stringify(events)));
  expect(facts.eventSeq).toBe(state.headEventSeq);
  expect(facts.frames).toStrictEqual(state.frames);
  expect(facts.checkpoints).toStrictEqual(state.checkpoints);
  expect(facts.activations).toStrictEqual(state.factsSummary.activations);
  expect(facts.writeLocks).toStrictEqual(state.factsSummary.writeLocks);
  expect(projectTrajectory(facts)).toStrictEqual(state.trajectory);
  expect(projectWaitingReasons(facts)).toStrictEqual(state.waitingReasons);
  expect(state.run).toStrictEqual({
    runId: facts.runId,
    runMode: facts.baseline.runMode,
    status: facts.status,
    headEventSeq: facts.eventSeq,
  });
  expect(state.openGates).toStrictEqual(
    Object.values(facts.activations).flatMap(activation =>
      activation.gate?.status === 'open' ? [activation.gate] : [],
    ),
  );
  expect(state.factsSummary).toStrictEqual({
    status: facts.status,
    bundleDigest: facts.bundle.bundleDigest,
    rootFrameId: facts.rootFrameId,
    activations: facts.activations,
    writeLocks: facts.writeLocks,
  });
  if (facts.completedOutcome) {
    expect(resolveGraphOutputs(facts, facts.rootFrameId, facts.completedOutcome)).toStrictEqual({
      ok: true,
      outputs: state.outputs,
    });
  }
  return facts;
}

async function assertWinner(driver: Driver, state: InspectRunResult, score: number) {
  const facts = await replay(driver, state);
  const winner = state.trajectory.loops[0]!.incumbent!;
  expect(winner.objectiveScore).toBe(score);
  expect(state.outputs?.best).toStrictEqual(winner.candidateRef);
  expect(state.outputs?.bestReport).toStrictEqual(winner.reportRef);
  const consumer = Object.values(facts.attempts).find(
    attempt => attempt.nodeId === 'consume_winner',
  )!;
  expect(consumer.status).toBe('succeeded');
  expect(consumer.bindings).toStrictEqual([{ consumerPort: 'best', ref: winner.candidateRef }]);
  expect(state.outputs?.consumed?.digest).toBe(winner.candidateRef.digest);
  expect(state.outputs?.consumed?.parents).toStrictEqual([
    winner.reportRef.evalReport!.candidatePointer,
  ]);
}

async function freezeExperiment(
  driver: Driver,
  checkpoint: RunCheckpoint,
  baseline: WorkflowBundle,
  proposed: WorkflowBundle,
  manifest: string,
  name: string,
) {
  const proposal: EvolutionProposal = {
    proposalId: name,
    baselineBundleDigest: baseline.bundleDigest,
    proposedBundleDigest: proposed.bundleDigest,
    evalSpecDigest: manifest,
    targetChangeSummary: 'Change only step C prompt',
    evidenceRunIds: ['source'],
  };
  const proposalDigest = await driver.put(canonicalJson(proposal));
  const spec: ControlledExperimentSpec = {
    experimentId: name,
    sourceRunId: 'source',
    sourceCheckpointId: checkpoint.checkpointId,
    sourceEventSeq: checkpoint.sourceEventSeq,
    sourceBundleDigest: checkpoint.sourceBundleDigest,
    targetLoopPath: [],
    targetLoopNodeId: 'search',
    evalSpecManifestDigest: manifest,
    permissionPolicyDigest: computeCanonicalDigest({ trustedExecution: true }),
    generatorPermissionPolicyDigest: computeCanonicalDigest({
      trustedExecution: true,
      codex: {
        sandbox: 'read-only',
        isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
      },
    }),
    reportSelectionPolicy: 'final_incumbent_fresh_only',
    evalGateSpec: {
      gateId: 'score',
      evalSpecDigest: manifest,
      objectiveMetric: 'score',
      direction: 'maximize',
      minImprovement: 2,
    },
    proposalRef: { proposalId: name, blobDigest: proposalDigest },
  };
  return {
    spec,
    proposal,
    proposalDigest,
    experimentSpecDigest: await driver.put(canonicalJson(spec)),
  };
}

async function readyFork(driver: Driver, runId: string, position: string) {
  await driver.wait(runId);
  if (position === 'prepare_baseline') await driver.submit(runId);
  return driver.activationPreview(runId);
}

async function runExperiment(
  driver: Driver,
  dataDir: string,
  checkpoint: RunCheckpoint,
  baseline: WorkflowBundle,
  proposed: WorkflowBundle,
  manifest: string,
  name: string,
  score: number,
  basePrompt: AssetRef,
  proposedPrompt: AssetRef,
) {
  const { spec, proposal, proposalDigest, experimentSpecDigest } = await freezeExperiment(
    driver,
    checkpoint,
    baseline,
    proposed,
    manifest,
    name,
  );
  const position = checkpoint.completedNodeId;
  const previewDraft = (draftBundle: WorkflowBundle) =>
    driver.call<Exclude<PreviewResult, { oversized: true }>>('preview', {
      mode: 'draft',
      sourceRunId: 'source',
      checkpointId: checkpoint.checkpointId,
      targetNodeId: 'C',
      draftBundle,
    });
  const draftPreviews = [await previewDraft(baseline), await previewDraft(proposed)];
  if (position === 'prepare_baseline') {
    for (const preview of draftPreviews) {
      expect(preview).toStrictEqual({ status: 'pending_bindings', pendingBindings: ['draft'] });
    }
  } else {
    for (const preview of draftPreviews) expect(preview.status).toBe('compiled');
  }
  const left = `${name}-baseline`;
  const right = `${name}-proposed`;
  const fork = (newRunId: string, draftBundle: WorkflowBundle, proposalId?: string) =>
    driver.call('fork', {
      newRunId,
      draftBundle,
      sourceRunId: 'source',
      checkpointId: checkpoint.checkpointId,
      experimentSpecDigest,
      idempotencyKey: newRunId,
      ...(proposalId ? { proposalId } : {}),
    });
  await fork(left, baseline);
  await fork(right, proposed, proposal.proposalId);
  const [before, after] = [
    await readyFork(driver, left, position),
    await readyFork(driver, right, position),
  ];
  const { entries } = computeEnvelopeDiff(before.preview.envelope, after.preview.envelope);
  const expectedInstructions = {
    field: 'instructions',
    left: 'baseline\n\nInput draft: draft\n\nOutput candidate: final message',
    right:
      (score > 10 ? 'improved' : 'regressed') +
      '\n\nInput draft: draft\n\nOutput candidate: final message',
  };
  expect(
    entries.filter(entry => entry.field !== 'inputs' && entry.field !== 'envelopeDigest'),
  ).toStrictEqual([
    expectedInstructions,
    {
      field: 'promptRef',
      left: basePrompt,
      right: proposedPrompt,
    },
    {
      field: 'payload',
      left: {
        ...before.preview.envelope.payload,
        config: { ...(before.preview.envelope.payload.config as object), promptRef: basePrompt },
      },
      right: {
        ...before.preview.envelope.payload,
        config: {
          ...(before.preview.envelope.payload.config as object),
          promptRef: proposedPrompt,
        },
      },
    },
  ]);
  expect(before.preview.envelope.inputs[0]?.ref.digest).toBe(
    after.preview.envelope.inputs[0]?.ref.digest,
  );
  if (position === 'B') {
    expect(before.preview.envelope.inputs).toStrictEqual(after.preview.envelope.inputs);
    expect(draftPreviews).toStrictEqual([before.preview, after.preview]);
  }
  for (const [runId, ready, expectedScore] of [
    [left, before, 10],
    [right, after, score],
  ] as const) {
    const waiting = await driver.inspect(runId);
    expect(waiting.trajectory.attempts.some(attempt => attempt.nodeId === 'C')).toBe(false);
    await driver.call('submit', {
      runId,
      actorId: 'benchmark-b',
      idempotencyKey: ready.activationId,
      targetActivationId: ready.activationId,
      expectedEnvelopeDigest: ready.preview.envelopeDigest,
    });
    const state = await driver.wait(runId);
    expect(state.run.status).toBe('completed');
    expect(state.trajectory.attempts.map(attempt => attempt.nodeId)).toStrictEqual(
      position === 'B'
        ? ['C', 'evaluate', 'consume_winner']
        : ['A', 'B', 'C', 'evaluate', 'consume_winner'],
    );
    await assertWinner(driver, state, expectedScore);
  }
  const params = { experimentSpecDigest, baselineRunId: left, proposedRunId: right };
  const comparison = await driver.call<CompareResult>('compare', params);
  expect(comparison).toMatchObject({
    comparable: true,
    reasons: [],
    verdict: { decision: score > 10 ? 'accept' : 'reject' },
    controlEvidence: { proposalId: proposal.proposalId, proposalDigest },
  });
  const wrongControls = await driver.call<CompareResult>('compare', {
    ...params,
    evalGateSpec: { ...spec.evalGateSpec, minImprovement: 99 },
  });
  expect(wrongControls).toMatchObject({
    comparable: false,
    reasons: ['experiment_binding_mismatch'],
  });
  expect(wrongControls.verdict).toBeUndefined();
  const swapped = await driver.call<CompareResult>('compare', {
    ...params,
    baselineRunId: right,
    proposedRunId: left,
  });
  expect(swapped.comparable).toBe(false);
  expect(swapped.reasons).toContain('proposal_bundle_mismatch');
  expect(swapped.verdict).toBeUndefined();
  if (score > 10) {
    const wrongBundle = `${name}-wrong-bundle`;
    await fork(wrongBundle, baseline, proposal.proposalId);
    await readyFork(driver, wrongBundle, position);
    const wrongState = await driver.submit(wrongBundle);
    await assertWinner(driver, wrongState, 10);
    const wrongAttribution = await driver.call<CompareResult>('compare', {
      ...params,
      proposedRunId: wrongBundle,
    });
    expect(wrongAttribution).toMatchObject({
      comparable: false,
      reasons: ['proposal_bundle_mismatch'],
    });
    expect(wrongAttribution.verdict).toBeUndefined();
  }
  const db = new DatabaseSync(join(dataDir, 'adf.sqlite'), { readOnly: true });
  try {
    for (const runId of [left, right]) {
      expect(
        db
          .prepare('SELECT object_ref FROM pins WHERE owner_id = ? AND object_ref = ?')
          .get(runId, proposalDigest)?.object_ref,
      ).toBe(proposalDigest);
    }
  } finally {
    db.close();
  }
  return { params, comparison, proposalDigest, proposal };
}

it.each(['prepare_baseline', 'B'] as const)(
  'Benchmark B forks from %s with exact proposal attribution and immutable prefix',
  async position => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-b-'));
    const dataDir = join(directory, 'data');
    const executable = join(directory, 'fake-codex');
    writeFileSync(
      executable,
      `${[
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli mock"; exit 0; fi',
        'while [ "$1" != "-o" ]; do shift; done',
        'output="$2"',
        'shift 3',
        'test "$(cat draft)" = 10 || exit 1',
        'case "$1" in',
        'baseline*) printf 10 > "$output";;',
        'improved*) printf 13 > "$output";;',
        'regressed*) printf 7 > "$output";;',
        '*) exit 1;;',
        'esac',
      ].join('\n')}\n`,
      { mode: 0o700 },
    );
    registerOfflineAgent(executable, 'codex', 'codex-cli mock', ({ instructions, readInput }) => {
      expect(readInput('draft')).toBe('10');
      const score = instructions.startsWith('baseline')
        ? '10'
        : instructions.startsWith('improved')
          ? '13'
          : instructions.startsWith('regressed')
            ? '7'
            : undefined;
      if (score === undefined) throw new Error('Unknown Benchmark B fixture prompt');
      return { files: { 'codex-last-message.txt': score } };
    });
    registerNumericVerifier(verifier, { allowedScores: [7, 10, 13] });
    const prompt = (content: string): AssetRef => ({
      id: 'candidate-prompt',
      version: 1,
      digest: digest(content),
    });
    const baselinePrompt = prompt('baseline');
    const improvedPrompt = prompt('improved');
    const regressedPrompt = prompt('regressed');
    const manifest = canonicalJson({
      verifierDigest: digest(verifier),
      testSetDigest: digest('[7,10,13]'),
      referenceOutputDigest: digest('[]'),
      toolchain: { version: 'offline', verifierExecutable: testPython() },
      compilerArgs: [],
      metric: 'score',
      direction: 'maximize',
      aggregation: 'single',
    });
    const manifestDigest = digest(manifest);
    const build = (ref: AssetRef, tamper?: 'prepare_baseline' | 'B') =>
      benchmarkBWorkflow(manifestDigest, executable, ref, tamper);
    const baseline = build(baselinePrompt);
    const improved = build(improvedPrompt);
    const regressed = build(regressedPrompt);
    const tampered = build(improvedPrompt, position);
    const policy = join(directory, 'policy.json');
    policyFile(policy, [baseline, improved, regressed, tampered], verifier);
    const driver = await publicDriver(
      dataDir,
      ['--policy', policy, '--codex-executable', executable],
      fixtureHostEnabled,
    );
    let closed = false;
    try {
      for (const content of [
        verifier,
        '[7,10,13]',
        '[]',
        manifest,
        'baseline',
        'improved',
        'regressed',
        '10',
      ]) {
        await driver.put(content);
      }
      await driver.call('run', {
        runId: 'source',
        idempotencyKey: 'source',
        runMode: 'debug',
        bundle: baseline,
        parameters: {},
        entryArtifacts: {
          source: {
            id: 'source',
            version: 1,
            digest: digest('10'),
            kind: 'file',
            producerAttemptId: null,
            parents: [],
          },
        },
      });
      const beforeLoop = await driver.wait('source');
      expect(beforeLoop.trajectory.attempts.map(attempt => attempt.nodeId)).toStrictEqual([
        'prepare_baseline',
      ]);
      const beforeC = await driver.submit('source');
      expect(beforeC.trajectory.attempts.map(attempt => attempt.nodeId)).toStrictEqual([
        'prepare_baseline',
        'A',
        'B',
      ]);
      const checkpoint = Object.values((position === 'B' ? beforeC : beforeLoop).checkpoints).find(
        item => item.completedNodeId === position,
      )!;
      expect(checkpoint.resumable).toBe(true);
      const prefix = applyEvents(
        null,
        (await driver.events('source')).filter(
          event => event.eventSeq <= checkpoint.sourceEventSeq,
        ),
      );
      if (position === 'prepare_baseline') {
        expect(prefix.loopActivations).toStrictEqual({});
      } else {
        const loop = Object.values(prefix.loopActivations)[0]!;
        expect(loop.startedIterations).toBe(1);
        expect(loop.incumbentIndex).toBeNull();
        expect(loop.candidates).toStrictEqual([]);
      }
      const parent = await driver.submit('source');
      await assertWinner(driver, parent, 10);
      const workspace = join(dataDir, 'workspaces', digest('source').slice(0, 16));
      const files = workspaceSnapshot(workspace);
      expect(Object.keys(files).length).toBeGreaterThan(0);
      const rejected = await driver.raw('fork', {
        newRunId: 'tampered',
        idempotencyKey: 'tampered',
        sourceRunId: 'source',
        checkpointId: checkpoint.checkpointId,
        draftBundle: tampered,
      });
      expect(rejected).toMatchObject({
        error: {
          data: {
            code: 'fork_rejected',
            diagnostics: [
              {
                code: 'fork_prefix_incompatible',
                nodeId: position,
                graphPath: position === 'B' ? [{ nodeId: 'search', slot: 'loop_body' }] : [],
              },
            ],
          },
        },
      });
      const accepted = await runExperiment(
        driver,
        dataDir,
        checkpoint,
        baseline,
        improved,
        manifestDigest,
        'improve',
        13,
        baselinePrompt,
        improvedPrompt,
      );
      const declined = await runExperiment(
        driver,
        dataDir,
        checkpoint,
        baseline,
        regressed,
        manifestDigest,
        'regress',
        7,
        baselinePrompt,
        regressedPrompt,
      );
      expect(await driver.inspect('source')).toStrictEqual(parent);
      expect(workspaceSnapshot(workspace)).toStrictEqual(files);
      await driver.close();
      closed = true;
      const restarted = await publicDriver(dataDir, [], fixtureHostEnabled);
      try {
        for (const experiment of [accepted, declined]) {
          expect(await restarted.call('compare', experiment.params)).toStrictEqual(
            experiment.comparison,
          );
          const stored = await restarted.call<{ contentBase64: string }>('blob.get', {
            digest: experiment.proposalDigest,
            inlineBase64: true,
          });
          expect(JSON.parse(Buffer.from(stored.contentBase64, 'base64').toString())).toStrictEqual(
            experiment.proposal,
          );
        }
        expect(await restarted.inspect('source')).toStrictEqual(parent);
      } finally {
        await restarted.close();
      }
    } finally {
      if (!closed) await driver.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120000,
);
