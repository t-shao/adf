import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import {
  BlobStore,
  type BoundRun,
  createHostCompiler,
  createLocalWorker,
  deploymentOf,
  type HostPolicy,
  MemoryHost,
  MemoryRun,
  type MemoryRunRequest,
  ReceiptStore,
  type RunnerGrants,
  validateRunnerCredentials,
  type WorkerPort,
  workflowWorker,
} from '@adf/runtime/host';
import { openCheckpoints } from '../checkpoints.js';
import type { PreparedTrial } from './validation.js';

export interface LocalTrial extends BoundRun {
  memory: MemoryRun;
  runner: Pick<WorkerPort, 'queryStep'>;
}

interface Controls extends Pick<MemoryRunRequest, 'workflow' | 'roles' | 'contractDigest'> {
  planId: string;
  revision: string;
  policy: HostPolicy;
  runners: RunnerGrants;
  autonomous: readonly string[];
  check(): void;
}

/** One private validation directory, one read-only catalog, separate graph threads per arm.
 * The owner checks the current registration and pinned tools before each dispatch. */
export async function prepareLocalTrials(
  controls: Controls,
  prepare: (session: (key?: string) => LocalTrial) => Promise<readonly PreparedTrial[]>,
) {
  const { planId, revision, policy, runners, workflow, roles, check, autonomous } = controls;
  if (
    !policy.memory ||
    deploymentOf(policy) !== 'standard' ||
    ![planId, revision].every(id => /^[a-f0-9]{64}$/.test(id))
  )
    throw new Error('Expected a standard owner policy and a frozen validation plan');
  if (Object.values(roles).some(node => node.config.trajectory !== undefined))
    throw new Error('Development trajectory capture is forbidden on holdouts');
  validateRunnerCredentials(policy.debugCredentials, runners);
  check();
  const dir = join(policy.memory.directory, 'validation', planId);
  const blobs = new BlobStore(dir);
  const manifestDigest = digest([revision, planId]);
  const scope = {
    runId: planId,
    workflow,
    roles,
    ...(controls.contractDigest && { contractDigest: controls.contractDigest }),
  };
  const project = MemoryHost.open(policy.memory);
  let memory: MemoryRun;
  try {
    const frozen = await project.freeze(scope, blobs);
    memory = new MemoryRun(policy.memory, scope, frozen.manifest, blobs);
  } finally {
    project.close();
  }
  const receipts = new ReceiptStore(join(dir, 'receipts.sqlite'));
  let saver: ReturnType<typeof openCheckpoints> | undefined;
  function close() {
    try {
      saver?.db.close();
    } finally {
      receipts.close();
    }
  }
  try {
    const checkpointer = openCheckpoints(join(dir, 'graph.sqlite'));
    saver = checkpointer;
    // The prepared plan can bind additional nodes. Never propagate the development
    // capture grant to a validation worker, even if it shares the owner's policy.
    const { allowDevelopmentTrajectories: _capture, ...validationPolicy } = policy;
    const runtime = createLocalWorker(
      createHostCompiler(blobs, runners, memory),
      validationPolicy,
      blobs,
      receipts,
      runners,
    );
    const runner = { queryStep: runtime.queryStep.bind(runtime) };
    const trials = await prepare(key => {
      const runId = key === undefined ? planId : digest([planId, key]);
      const worker = workflowWorker(runtime, receipts, blobs, runId, manifestDigest, memory, {
        inputs: [],
        autonomous,
        check,
      });
      return { runId, blobs, receipts, manifestDigest, worker, runner, memory, checkpointer };
    });
    return { trials, close };
  } catch (error) {
    close();
    throw error;
  }
}
