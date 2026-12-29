import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  BlobStore,
  deploymentOf,
  evaluationRunner,
  FileLock,
  type GraphAction,
  linkWorkflowRun,
  loadHostPolicy,
  MemoryHost,
  type MemoryManifest,
  type MemoryPolicy,
  MemoryRun,
  type MemoryRunRequest,
  pinDeployment,
  ReceiptStore,
  type RunnerGrants,
  recordMemoryActivity,
  validateRunnerCredentials,
} from '@adf/runtime/host';
import type { TaskManifest } from './task-request.js';
import { registeredScope, templateBindings } from './templates/registry.js';
import {
  bindRunners,
  type Descriptor,
  type Fingerprints,
  type prepareTask,
  readWorkflow,
  registeredTools,
} from './workflow-definition.js';
import { workflowId } from './workflows/registration.js';
import type { WorkflowRegistry } from './workflows/registry.js';

const version = 'adf.workflow-manifest/v1';
function memoryRequest(
  descriptor: Descriptor,
  runId: string,
  task?: TaskManifest,
): MemoryRunRequest | undefined {
  const { steps, source } = descriptor;
  const { memory: roles } = templateBindings(steps);
  if (!Object.values(roles).some(node => node.config.memory !== undefined)) return;
  return {
    runId,
    workflow: workflowId(steps),
    ...registeredScope(steps),
    roles,
    evalSpecDigests: Object.values(steps.nodes)
      .filter(node => node.runner.id === evaluationRunner.id)
      .map(node => String(node.config.evalSpecDigest)),
    taskDigest: task?.inputDigest ?? source.digest,
    sourceDigest: task?.inputs.find(input => input.entry)?.sha256 ?? source.digest,
  };
}

async function freezeMemory(
  descriptor: Descriptor,
  owner: MemoryPolicy | undefined,
  blobs: BlobStore,
  task?: TaskManifest,
) {
  const request = memoryRequest(descriptor, randomUUID(), task);
  if (!request) return;
  if (!owner) throw new Error('Memory requires an owner policy');
  const project = MemoryHost.open(owner, undefined, recordMemoryActivity(blobs.dataDir));
  try {
    const run = await project.freeze(request, blobs);
    return run.manifest;
  } finally {
    project.close();
  }
}

function restoreMemory(
  descriptor: Descriptor,
  owner: MemoryPolicy | undefined,
  pinned: MemoryManifest | undefined,
  blobs: BlobStore,
  readOnly: boolean,
  manifestDigest: string,
  task?: TaskManifest,
) {
  const request = memoryRequest(descriptor, pinned?.runId ?? '', task);
  if (!request && !pinned) return;
  if (!request || !pinned || !owner) throw new Error('Missing or unexpected memory manifest');
  // Legacy registered snapshots are inspectable, never silently resumed under a new contract.
  if (readOnly && !pinned.contractDigest && request.contractDigest) {
    const { contractDigest: _legacy, ...legacy } = request;
    return new MemoryRun(owner, legacy, pinned, blobs);
  }
  // Approvals, status and retries only consult the immutable run. Open the project on feedback.
  return new MemoryRun(
    owner,
    request,
    pinned,
    blobs,
    readOnly
      ? undefined
      : {
          async batch(entries) {
            const project = MemoryHost.open(owner, undefined, recordMemoryActivity(blobs.dataDir));
            try {
              project.assertFrozen(request, pinned);
              const sourceDigest =
                task?.inputs.find(input => input.entry)?.sha256 ?? descriptor.source.digest;
              await project.observeBatch(
                entries.map(({ observation, selection, replay }) => ({
                  observation: { ...observation, manifestDigest, ...(task && { sourceDigest }) },
                  ...(selection && { selection }),
                  ...(replay && { replay }),
                })),
              );
            } finally {
              project.close();
            }
          },
        },
  );
}

type ReviewArgs = Omit<GraphAction, 'action'> & { action: GraphAction['action'] | 'cancel' };

export interface WorkflowHostRequest extends ReviewArgs {
  readonly workflows?: WorkflowRegistry;
  readonly policyPath: string;
  readonly dataDir: string;
  readonly config?: string;
  /** Checked against the files actually parsed and executable bindings used for this run. */
  readonly expectedProfile?: string;
  readonly prepared?: ReturnType<typeof prepareTask>;
  readonly checkTask?: (task: TaskManifest) => void;
  /** An open registry may narrow the original grant, never enlarge it. */
  readonly publishEvidence?: boolean;
  readonly runId?: string;
  readonly runners?: RunnerGrants;
}

export interface WorkflowManifest {
  version: string;
  workflow: Descriptor;
  policyDigest: string;
  deploymentDigest?: string;
  runId: string;
  runners: ReturnType<typeof bindRunners>;
  memory?: MemoryManifest;
  task?: TaskManifest;
}

function admit(request: WorkflowHostRequest, fingerprints?: Fingerprints) {
  const { action, policyPath, dataDir, config } = request;
  if ((action === 'run') !== Boolean(config)) throw new Error('Run requires its admitted profile');
  const policy = loadHostPolicy(
    policyPath,
    action === 'status' || action === 'cancel' ? action : undefined,
  );
  const runners = request.runners ?? {};
  if (deploymentOf(policy) === 'trusted-only') throw new Error('Unsupported workflow deployment');
  if (policy.unisolated) {
    if (request.expectedProfile || request.prepared || request.checkTask)
      throw new Error('Workspace profiles require standard deployment');
    if (Object.keys(runners).length && !policy.unisolated.scope.includes('agent'))
      throw new Error('Missing Agent consent');
  }
  validateRunnerCredentials(policy.debugCredentials, runners);
  const bindings = bindRunners(runners, action === 'status' ? fingerprints : undefined);
  const policyDigest = policy.sourceDigest;
  const requestedId = request.runId ?? 'workflow-run';
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(requestedId)) throw new Error('Invalid run identity');
  const initial = config ? loadTemplate(resolve(config)) : undefined;
  function loadTemplate(file: string) {
    const source = readFileSync(file, 'utf8');
    if (
      request.expectedProfile &&
      digest([source, policyDigest, bindings]) !== request.expectedProfile
    )
      throw new RpcFault('stale_conflict', 'Profile changed before dispatch');
    if (request.prepared) {
      if (!request.checkTask || !request.expectedProfile)
        throw new Error('Task requires an owner registration');
      request.checkTask(request.prepared.task);
      return request.prepared;
    }
    return readWorkflow(file, source, runners, {
      owner: policy.memory,
      workflows: request.workflows,
    });
  }
  if (initial && !policy.memory && memoryRequest(initial.descriptor, requestedId)) {
    throw new Error('Memory requires an owner policy');
  }
  const requestedPath = resolve(dataDir);
  if (action === 'run') {
    if (existsSync(requestedPath))
      throw new Error('Run directory exists. Use a new state directory.');
    mkdirSync(requestedPath, { mode: 0o700 });
  }
  const info = lstatSync(requestedPath);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('State directory must be private and owner-controlled');
  const dir = realpathSync(requestedPath);
  const deploymentDigest = pinDeployment(policy, dir, Boolean(initial));
  const marker = join(dir, 'workflow-manifest.json');
  if (!initial && (!existsSync(marker) || !lstatSync(marker).isFile()))
    throw new Error('Not a workflow directory. Use a new state directory.');
  const receiptPath = join(dir, 'receipts.sqlite');
  if (!initial) {
    if (!existsSync(receiptPath)) throw new Error('Missing receipts. Use a new state directory.');
    ReceiptStore.assertFormat(receiptPath);
  }

  return {
    policy,
    runners,
    bindings,
    policyDigest,
    deploymentDigest,
    requestedId,
    initial,
    dir,
    marker,
    receiptPath,
  };
}

async function bindManifest(
  request: WorkflowHostRequest,
  scope: ReturnType<typeof admit>,
  blobs: BlobStore,
) {
  const { policy, bindings, policyDigest, requestedId, initial, marker } = scope;
  if (initial) {
    for (const value of initial.assets.blobs.values())
      await blobs.putBytes(value.bytes, value.digest);
    if (
      templateBindings(initial.descriptor.steps).workers.some(
        node => policy.allowsExecutionNode?.(node, blobs) !== true,
      )
    ) {
      throw new Error('Workflow contains a node absent from the host policy');
    }
    const memory = await freezeMemory(
      initial.descriptor,
      policy.memory,
      blobs,
      request.prepared?.task,
    );
    const manifest = {
      version,
      workflow: initial.descriptor,
      policyDigest,
      ...(scope.deploymentDigest && { deploymentDigest: scope.deploymentDigest }),
      runId: requestedId,
      runners: bindings,
      ...(memory ? { memory } : {}),
      ...(request.prepared ? { task: request.prepared.task } : {}),
    };
    writeFileSync(marker, canonicalJson(manifest), { flag: 'wx', mode: 0o600, flush: true });
  }
  const manifest = JSON.parse(readFileSync(marker, 'utf8')) as WorkflowManifest;
  if (manifest.workflow?.steps?.kind !== 'registered')
    throw new Error(
      'Unsupported legacy built-in workflow manifest; reopen with a compatible host version',
    );
  if (
    manifest.version !== version ||
    (request.runId !== undefined && manifest.runId !== request.runId) ||
    manifest.policyDigest !== policyDigest ||
    manifest.deploymentDigest !== scope.deploymentDigest ||
    canonicalJson(manifest.runners) !== canonicalJson(bindings)
  )
    throw new Error('Workflow host version or policy changed; refusing to resume');

  const { steps } = manifest.workflow;
  if (!request.workflows) throw new RpcFault('stale_conflict', 'Missing workflow registration');
  request.workflows.resolve(steps.id, steps.revision);
  return manifest;
}

export async function openWorkflowDirectory(
  request: WorkflowHostRequest,
  fingerprints?: Fingerprints,
) {
  const scope = admit(request, fingerprints);
  const { policy, runners, initial, dir, receiptPath } = scope;
  const { action } = request;
  const readOnly = action === 'status' || action === 'cancel';
  const lock = readOnly ? undefined : FileLock.tryAcquire(join(dir, 'host.lock'));
  if (!readOnly && !lock)
    throw new RpcFault('driver_busy', 'Workflow directory has an active owner');
  try {
    const blobs = new BlobStore(dir, [], readOnly);

    const manifest = await bindManifest(request, scope, blobs);
    const { workflow, runId } = manifest;
    if (!readOnly) linkWorkflowRun(dir, 'registered');
    const manifestDigest = digest(manifest);
    const graphPath = join(dir, 'graph.sqlite');
    if (readOnly && !existsSync(graphPath)) throw new Error('Graph has not initialized');
    const receipts = new ReceiptStore(receiptPath, action === 'status');
    try {
      const { task } = manifest;
      const expected = manifestDigest;
      if (receipts.workflowManifest(runId, initial ? expected : undefined) !== expected)
        throw new Error('Workflow memory manifest changed or release pin invalid');
      if (
        task &&
        (task.version !== 'adf.task/v1' ||
          task.budget.rounds !== workflow.maxIterations ||
          'seed' in task ||
          (task.origin && task.origin.mode !== 'artifact') ||
          task.explore?.modes.some(mode => mode !== 'artifact'))
      )
        throw new Error('Invalid task manifest');
      const checkTask = () => {
        if (!task) {
          const { steps } = workflow;
          const current = registeredTools(steps, sha => blobs.read(sha));
          if (
            digest([steps.executables, steps.verifiers ?? null]) !==
            digest([current.executables, current.verifiers ?? null])
          )
            throw new RpcFault('stale_conflict', 'Workflow executable changed');
          return;
        }
        if (!request.checkTask)
          throw new Error('Task execution requires the original owner registry');
        request.checkTask(task);
      };
      if (!readOnly) checkTask();
      const memory = restoreMemory(
        workflow,
        policy.memory,
        manifest.memory,
        blobs,
        readOnly,
        manifestDigest,
        task,
      );
      const guidance = task?.guidance
        ? receipts.guidance(runId, task.guidance, Boolean(initial))
        : undefined;
      if (initial && request.prepared?.suggestion) {
        if (!guidance) throw new Error('No recipient for the exploration');
        guidance.send({ ...request.prepared.suggestion, key: 'branch-start/v1' });
      }

      return {
        dir,
        graphPath,
        readOnly,
        policy,
        runners,
        blobs,
        manifest,
        manifestDigest,
        receipts,
        checkTask,
        memory,
        guidance,
        close() {
          try {
            receipts.close();
          } finally {
            lock?.release();
          }
        },
      };
    } catch (error) {
      receipts.close();
      throw error;
    }
  } catch (error) {
    lock?.release();
    throw error;
  }
}
