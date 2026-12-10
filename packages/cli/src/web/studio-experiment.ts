import { randomUUID } from 'node:crypto';
import type { EvolutionProposal } from '@adf/experiment';
import { canonicalJson, computeCanonicalDigest, type WorkflowBundle } from '@adf/kernel';
import { ERROR_CODES, type InspectRunResult, type RpcError } from '@adf/protocol';
import type { ControlledExperimentSpec } from '@adf/runtime';
import { type DraftEdit, draft } from './studio-draft.js';
import { call, put, type StudioDriver, StudioFault } from './studio-driver.js';
import { generatorPolicyDigest } from './studio-policy.js';

async function existingRun(
  driver: StudioDriver,
  runId: string,
): Promise<InspectRunResult | undefined> {
  try {
    return await call<InspectRunResult>(driver, 'inspect', { runId });
  } catch (error) {
    if (error instanceof StudioFault) {
      const detail = error.detail as RpcError;
      if (detail.data?.code === 'run_not_found' || detail.code === ERROR_CODES.run_not_found)
        return undefined;
    }
    throw error;
  }
}

export async function proposalFork(driver: StudioDriver, runId: string, input: unknown) {
  const edit = await draft(driver, runId, input);
  const newRunId = `studio-fork-${randomUUID()}`;
  const result = await call(driver, 'fork', {
    newRunId,
    sourceRunId: runId,
    checkpointId: edit.checkpointId,
    draftBundle: edit.draftBundle,
    idempotencyKey: newRunId,
    runMode: 'debug',
    ...(edit.proposal ? { proposalId: edit.proposal.proposalId } : {}),
  });
  return {
    result,
    runId: newRunId,
    proposal: edit.proposal,
    bundleDigest: edit.draftBundle.bundleDigest,
  };
}

async function frozenExperiment(
  driver: StudioDriver,
  expected: ControlledExperimentSpec,
  runs: readonly { runId: string; bundle: WorkflowBundle }[],
) {
  let frozen: { spec: ControlledExperimentSpec; experimentSpecDigest: string } | undefined;
  for (const run of runs) {
    const existing = await existingRun(driver, run.runId);
    if (!existing) continue;
    const experimentSpecDigest = existing.experimentSpecDigest;
    if (!experimentSpecDigest || existing.factsSummary.bundleDigest !== run.bundle.bundleDigest) {
      throw new Error('Existing fork does not match the proposal');
    }
    const spec = JSON.parse(
      (await driver.blob(experimentSpecDigest)).toString('utf8'),
    ) as ControlledExperimentSpec;
    const { generatorPermissionPolicyDigest: _generatorPolicy, ...identity } = spec;
    if (
      computeCanonicalDigest(spec) !== experimentSpecDigest ||
      canonicalJson(identity) !== canonicalJson(expected) ||
      (frozen && frozen.experimentSpecDigest !== experimentSpecDigest)
    ) {
      throw new Error('Existing fork does not match the frozen experiment');
    }
    frozen = { spec, experimentSpecDigest };
  }
  return frozen;
}

function expectedExperimentSpec(
  runId: string,
  edit: DraftEdit,
  proposal: EvolutionProposal,
  proposalDigest: string,
): ControlledExperimentSpec {
  const { context } = edit;
  const loop = context.selected;
  const selection = loop?.node.selection;
  if (!loop || selection?.kind !== 'best_evaluated') {
    throw new Error('Checkpoint has no unambiguous evaluated loop');
  }
  return {
    experimentId: proposal.proposalId,
    proposalRef: { proposalId: proposal.proposalId, blobDigest: proposalDigest },
    sourceRunId: runId,
    sourceCheckpointId: edit.checkpointId,
    sourceEventSeq: context.checkpoint.sourceEventSeq,
    sourceBundleDigest: context.bundle.bundleDigest,
    targetLoopPath: loop.graphPath,
    targetLoopNodeId: loop.nodeId,
    evalSpecManifestDigest: selection.evalSpecDigest,
    permissionPolicyDigest: computeCanonicalDigest({ trustedExecution: true }),
    reportSelectionPolicy: 'final_incumbent_fresh_only',
    evalGateSpec: {
      gateId: proposal.proposalId,
      evalSpecDigest: selection.evalSpecDigest,
      objectiveMetric: selection.objectiveMetric,
      direction: selection.direction,
      minImprovement: 0,
      requireBaselineHardGatePass: true,
    },
  };
}

async function prepareExperiment(
  driver: StudioDriver,
  runId: string,
  edit: DraftEdit,
  allowReadRoots: readonly string[],
  policySynced: boolean,
) {
  const { context, proposal } = edit;
  if (!proposal || context.selected?.node.selection.kind !== 'best_evaluated') {
    throw new Error('Checkpoint has no unambiguous evaluated loop');
  }
  const proposalDigest = await put(driver, Buffer.from(canonicalJson(proposal)));
  const expected = expectedExperimentSpec(runId, edit, proposal, proposalDigest);
  const baselineRunId = `${proposal.proposalId}-baseline`;
  const proposedRunId = `${proposal.proposalId}-proposed`;
  const frozen = await frozenExperiment(driver, expected, [
    { runId: baselineRunId, bundle: context.bundle },
    { runId: proposedRunId, bundle: edit.draftBundle },
  ]);
  const spec = frozen?.spec ?? {
    ...expected,
    generatorPermissionPolicyDigest: await generatorPolicyDigest(
      driver,
      runId,
      edit,
      allowReadRoots,
      policySynced,
    ),
  };
  const experimentSpecDigest =
    frozen?.experimentSpecDigest ?? (await put(driver, Buffer.from(canonicalJson(spec))));
  return { proposal, proposalDigest, experimentSpecDigest, baselineRunId, proposedRunId, spec };
}

type ExperimentTrace = Awaited<ReturnType<typeof prepareExperiment>>;

async function ensureExperimentForks(
  driver: StudioDriver,
  runId: string,
  edit: DraftEdit,
  trace: ExperimentTrace,
) {
  const { baselineRunId, proposedRunId, experimentSpecDigest, proposal } = trace;
  for (const [newRunId, draftBundle] of [
    [baselineRunId, edit.context.bundle],
    [proposedRunId, edit.draftBundle],
  ] as const) {
    if (await existingRun(driver, newRunId)) continue;
    try {
      await call(driver, 'fork', {
        newRunId,
        sourceRunId: runId,
        checkpointId: edit.checkpointId,
        draftBundle,
        experimentSpecDigest,
        idempotencyKey: `${newRunId}:${randomUUID()}`,
        runMode: 'debug',
        ...(newRunId === proposedRunId ? { proposalId: proposal.proposalId } : {}),
      });
    } catch (error) {
      if (!(error instanceof StudioFault)) throw error;
      return { ...trace, status: 'fork_blocked', failedRunId: newRunId, diagnostic: error.detail };
    }
  }
  return undefined;
}

async function experimentStatus(driver: StudioDriver, trace: ExperimentTrace) {
  const { baselineRunId, proposedRunId, experimentSpecDigest } = trace;
  const states = [];
  for (const runId of [baselineRunId, proposedRunId]) {
    states.push(await call<InspectRunResult>(driver, 'inspect', { runId }));
  }
  if (states.some(state => state.run.status === 'running')) {
    return { ...trace, status: 'running', runs: states.map(state => state.run) };
  }
  const comparison = await call(driver, 'compare', {
    experimentSpecDigest,
    baselineRunId,
    proposedRunId,
  });
  return { ...trace, status: 'complete', comparison };
}

export async function proposalCompare(
  driver: StudioDriver,
  runId: string,
  input: unknown,
  allowReadRoots: readonly string[] = [],
  policySynced = true,
) {
  const edit = await draft(driver, runId, input);
  const trace = await prepareExperiment(driver, runId, edit, allowReadRoots, policySynced);
  const blocked = await ensureExperimentForks(driver, runId, edit, trace);
  return blocked ?? experimentStatus(driver, trace);
}
