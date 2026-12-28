import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  admittedRunner,
  FileLock,
  type MemoryManifest,
  ReceiptStore,
  type RunArchive,
  type RunnerGrants,
  TaskBindingConflict,
} from '@adf/runtime/host';
import type { ForkRequest } from './exploration.js';
import {
  ownerTask,
  type TaskManifest,
  type TaskProfile,
  type TaskRequest,
  taskSummary,
} from './task-request.js';
import { parseWorkflowTemplate } from './templates/registry.js';
import { object, string } from './templates/validation.js';
import {
  assertAuthority,
  type Fingerprints,
  prepareTask,
  runnerBindings,
  taskDefinition,
} from './workflow-definition.js';
import { executeWorkflowHost, historicalPoint, WorkflowInspector } from './workflow-host.js';
import { type RegisteredWorkflow, workflowId } from './workflows/registration.js';
import { WorkflowRegistry } from './workflows/registry.js';

export interface ArchivedRun {
  readonly workflow: string;
  readonly task: ReturnType<typeof taskSummary>;
  readonly rerunOf?: string;
  readonly releases?: Readonly<Record<string, string>>;
  readonly memory?: MemoryManifest;
}

/** Owner-only projection. The archive stays open for the duration of the callback. */
export async function withRunArchive<T>(
  request: {
    registry: string;
    dataDir: string;
    runId: string;
    workflows?: readonly RegisteredWorkflow[];
  },
  project: (archive: RunArchive, run: ArchivedRun) => T | Promise<T>,
): Promise<T> {
  const { registry, dataDir, runId } = request;
  const workspace = new Workspace(
    dataDir,
    registry,
    false,
    new WorkflowRegistry(request.workflows),
  );
  const { owner, name } = workspace.binding(runId);
  if (!owner.publishEvidence) throw new RpcFault('invalid_params');
  return new WorkflowInspector().withArchive(owner, (archive, { manifest }) => {
    const { task, workflow, memory } = manifest;
    if (!task?.evidence || task.profile !== name) throw new RpcFault('stale_conflict');
    const rerunOf = workspace.rerunSource(runId, name);
    return project(archive, {
      workflow: workflowId(workflow.steps),
      task: taskSummary(task),
      ...(rerunOf && { rerunOf }),
      ...(workflow.releases && { releases: workflow.releases }),
      ...(memory && { memory }),
    });
  });
}

export interface Profile {
  config: string;
  policyPath: string;
  runners: RunnerGrants;
  title: string;
  description: string;
  task?: TaskProfile;
}

/** Read the same template and policy at preview and submission. Never resolve inputs on a listing. */
export function profileFiles(profile: Profile) {
  function read(file: string) {
    if (!statSync(file).isFile()) throw new Error('Expected a regular profile file');
    return readFileSync(file, 'utf8');
  }
  const source = read(profile.config);
  const policy = read(profile.policyPath);
  return {
    source,
    policy,
    revision: profile.task ? digest([source, policy, profile.task]) : digest([source, policy]),
  };
}

export function ownerProfiles(file: string) {
  const root = realpathSync(dirname(resolve(file)));
  const body = object(JSON.parse(readFileSync(file, 'utf8')), 'registry');
  const profiles = new Map<string, Profile>();
  for (const [name, value] of Object.entries(body)) {
    if (!/^[a-zA-Z0-9_-]{1,60}$/.test(name)) throw new Error('Invalid owner profile name');
    const profile = object(value, name, [
      'config',
      'policy',
      'runners',
      'title',
      'description',
      'task',
    ]);
    const path = (value: unknown) => resolve(root, string(value, 'path'));
    const runners = Object.fromEntries(
      Object.entries(object(profile.runners === undefined ? {} : profile.runners, 'runners')).map(
        ([id, raw]) => {
          admittedRunner(id);
          const spec = object(raw, id, ['executable']);
          return [id, { executable: path(spec.executable) }];
        },
      ),
    );
    const title = profile.title === undefined ? name : string(profile.title, 'title');
    const description =
      profile.description === undefined ? '' : string(profile.description, 'description');
    if (title.length > 80 || description.length > 320) throw new Error('Profile text too long');
    profiles.set(name, {
      config: path(profile.config),
      policyPath: path(profile.policy),
      runners,
      title,
      description,
      ...(profile.task === undefined ? {} : { task: ownerTask(name, root, profile.task) }),
    });
  }
  return profiles;
}

function assertDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error('Service directory must be private and owner-controlled');
}

export function submissionId(key: string) {
  return digest(['stdio/run/v1', key]);
}

const runName = /^[0-9a-f]{64}$/;

/** One registry and durable submission ledger, shared by local transports. */
export class Workspace {
  readonly root: string;
  private readonly database: string;
  private readonly lockPath: string;

  /** Only the first opener builds the catalog. Never wait on an execution or an RPC session. */
  static async open(
    directory: string,
    registry: string,
    initialize: boolean,
    workflows?: WorkflowRegistry,
  ) {
    for (let retry = 0; ; retry++) {
      try {
        return new Workspace(directory, registry, initialize, workflows);
      } catch (error) {
        if (
          !(error instanceof RpcFault) ||
          error.rpcError.data?.code !== 'driver_busy' ||
          retry >= 50
        )
          throw error;
        await delay(20);
      }
    }
  }

  constructor(
    directory: string,
    private readonly registry: string,
    initialize: boolean,
    readonly workflows = new WorkflowRegistry(),
  ) {
    this.currentProfiles();
    const requested = resolve(directory);
    if (initialize) mkdirSync(requested, { recursive: true, mode: 0o700 });
    assertDirectory(requested);
    this.root = realpathSync(requested);
    this.database = join(this.root, 'stdio-receipts.sqlite');
    this.lockPath = join(this.root, 'stdio-owner.lock');
    if (!existsSync(this.database)) {
      if (!initialize) throw new Error('Unknown service state. Use a new state directory.');
      this.initialize();
    }
    ReceiptStore.assertFormat(this.database);
    for (const entry of ['bindings', 'runs']) assertDirectory(join(this.root, entry));
  }

  private initialize() {
    // A foreign directory must remain untouched, including the lock file.
    if (readdirSync(this.root).length && !existsSync(this.lockPath))
      throw new Error('Unknown service state. Use a new state directory.');
    const lock = FileLock.tryAcquire(this.lockPath);
    if (!lock) throw new RpcFault('driver_busy');
    try {
      if (existsSync(this.database)) return;
      if (readdirSync(this.root).some(entry => entry !== 'stdio-owner.lock'))
        throw new Error('Unknown service state. Use a new state directory.');
      for (const entry of ['bindings', 'runs']) {
        mkdirSync(join(this.root, entry), { mode: 0o700 });
      }
      // Publish only after the SQLite header, schema and directories are all ready.
      const staging = `${this.database}.initializing`;
      new ReceiptStore(staging).close();
      renameSync(staging, this.database);
    } finally {
      lock.release();
    }
  }

  currentProfiles() {
    return ownerProfiles(this.registry);
  }

  profile(name: string, profiles = this.currentProfiles()) {
    const profile = profiles.get(name);
    if (!profile) throw new RpcFault('invalid_params', 'Unknown owner profile');
    return profile;
  }

  /** Check current owner grants at every dispatch. A pending approval cannot outlive a revocation. */
  authority(name: string) {
    const cache: Fingerprints = new Map();
    return (manifest: TaskManifest) => {
      const current = this.currentProfiles().get(name);
      if (!current?.task || name !== manifest.profile)
        throw new RpcFault('stale_conflict', 'Workflow registration was withdrawn');
      const { description } = taskDefinition(
        { ...current, task: current.task, workflows: this.workflows },
        cache,
        manifest.authority ? 'scope' : undefined,
      );
      if (description.revision !== (manifest.authority?.scope ?? manifest.revision))
        throw new RpcFault('stale_conflict', 'Workflow authority changed');
      assertAuthority(current.task, manifest.authority?.grant ?? description.revision);
    };
  }

  /** Preserve the first claim even if its graph later becomes unreadable. */
  submissionHistory(unavailable: ReadonlySet<string>) {
    const receipts = new ReceiptStore(this.database, true);
    try {
      const order = receipts.taskKeys();
      const recovered = new Map<string, Submission['status']>();
      for (const runId of unavailable) {
        try {
          const row = receipts.completedResult(runId) as Submission | undefined;
          if (row?.runId === runId && row.status.runId === runId) recovered.set(runId, row.status);
        } catch {
          // An unreadable submission cannot establish either identity or outcome.
        }
      }
      return { order, recovered };
    } finally {
      receipts.close();
    }
  }

  runs() {
    return readdirSync(join(this.root, 'bindings')).filter(id => runName.test(id));
  }

  /** A missing display link must not hide an otherwise readable run. */
  rerunSource(runId: string, name: string, profiles = this.currentProfiles()) {
    if (!runName.test(runId)) return;
    const path = join(this.root, 'bindings', `${runId}.rerun`);
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (
        !stat?.isFile() ||
        stat.size !== 64 ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0
      )
        return;
      const parent = readFileSync(path, 'utf8');
      if (parent !== runId && runName.test(parent) && this.binding(parent, profiles).name === name)
        return parent;
    } catch {
      // The reference is optional. Never use it for dispatch or recovery.
    }
  }

  binding(runId: string, profiles = this.currentProfiles()) {
    if (!runName.test(runId)) throw new RpcFault('invalid_params', 'Invalid run ID');
    const ref = join(this.root, 'bindings', runId);
    const stat = lstatSync(ref, { throwIfNoEntry: false });
    if (
      !stat?.isFile() ||
      stat.size > 60 ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new RpcFault('run_not_found');
    const name = readFileSync(ref, 'utf8');
    const { policyPath, runners, task, title } = this.profile(name, profiles);
    const dataDir = join(this.root, 'runs', runId);
    if (existsSync(dataDir)) assertDirectory(dataDir);
    return {
      name,
      title,
      registeredAt: stat.mtime.toISOString(),
      owner: {
        dataDir,
        policyPath,
        runners,
        runId,
        checkTask: this.authority(name),
        publishEvidence: Boolean(task?.evidence),
        workflows: this.workflows,
      },
    };
  }

  /** An older stdio host can still reserve the entire workspace. */
  busy() {
    if (!existsSync(this.lockPath)) return false;
    const lock = FileLock.tryAcquire(this.lockPath, false);
    lock?.release();
    return !lock;
  }

  async write<T>(work: (writer: WorkspaceWriter) => Promise<T>): Promise<T> {
    // A simultaneous probe can briefly hold the legacy lock.
    for (let retry = 0; this.busy(); retry++) {
      if (retry >= 3) throw new RpcFault('driver_busy');
      await delay(5);
    }
    // ReceiptStore serializes just the claim and finish transactions. No transaction
    // spans a model call. The per-run host.lock guards graph mutations.
    const receipts = new ReceiptStore(this.database);
    try {
      return await work(new WorkspaceWriter(this, receipts));
    } finally {
      receipts.close();
    }
  }
}

type Submission = {
  engine: 'langgraph';
  runId: string;
  status: Awaited<ReturnType<typeof executeWorkflowHost>>;
};

export class WorkspaceWriter {
  constructor(
    private readonly workspace: Workspace,
    private readonly receipts: ReceiptStore,
  ) {}

  private claim(binding: Parameters<ReceiptStore['claimTask']>[0], write = true) {
    try {
      return write ? this.receipts.claimTask(binding) : this.receipts.readTask(binding);
    } catch (error) {
      if (error instanceof TaskBindingConflict) throw new RpcFault('idempotency_conflict');
      throw error;
    }
  }

  fork(request: ForkRequest, accepted?: (runId: string) => void) {
    const { name, owner } = this.workspace.binding(request.runId);
    return this.submit(name, request.idempotencyKey, {
      fork: { request, owner },
      ...(accepted ? { accepted } : {}),
    });
  }

  /** Acknowledgement is safe only after the exclusive, durable binding is visible to readers. */
  async submit(
    name: string,
    key: string,
    options?: {
      revision?: string;
      rerunOf?: string;
      accepted?(runId: string): void;
      task?: TaskRequest;
      fork?: { request: ForkRequest; owner: ReturnType<Workspace['binding']>['owner'] };
    },
  ): Promise<Submission> {
    const profile = this.workspace.profile(name);
    const { config, policyPath, runners } = profile;
    const { source, policy, revision } = profileFiles(profile);
    if (JSON.parse(policy)?.deployment === 'unisolated')
      throw new RpcFault('invalid_params', 'Workspace profiles require standard deployment');
    if (options?.revision !== undefined && options.revision !== revision)
      throw new RpcFault('stale_conflict');
    const runId = submissionId(key);
    const bindings = runnerBindings(runners);
    const task = options?.task;
    const fork = options?.fork;
    if (fork && (task || !profile.task?.explore?.includes(fork.request.mode)))
      throw new RpcFault('invalid_params', 'This profile does not admit exploration');
    if (task && !profile.task)
      throw new RpcFault('invalid_params', 'Profile has no task input contract');
    const rerunOf = options?.rerunOf;
    if (
      rerunOf !== undefined &&
      (task || fork || runId === rerunOf || this.workspace.binding(rerunOf).name !== name)
    )
      throw new RpcFault('invalid_params', 'Invalid rerun source');
    const expectedProfile = digest([source, digest(policy), bindings]);
    const binding = {
      key: runId,
      inputDigest: rerunOf
        ? digest(['web/rerun/v1', name, rerunOf, profile.task ?? null])
        : fork
          ? digest(['stdio/fork/v1', name, fork.request, profile.task])
          : profile.task
            ? digest(['stdio/task/v1', name, task ?? null, profile.task])
            : digest(name),
      // The existing stdio ledger binds the original policy text.
      manifestDigest: digest([source, policy, bindings]),
    };
    const previous = this.claim(binding, false);
    if (previous?.state === 'completed') return previous.result as Submission;
    if (previous)
      throw new RpcFault(
        'driver_busy',
        'Submission needs explicit reconciliation; not resubmitted',
      );
    const prepared = profile.task
      ? prepareTask(
          { ...profile, task: profile.task, workflows: this.workspace.workflows },
          fork
            ? {
                fork: fork.request,
                point: await historicalPoint(fork.owner, fork.request),
                directory: fork.owner.dataDir,
              }
            : (task ?? { inputs: {}, metadata: {} }),
          expectedProfile,
        )
      : undefined;
    const checkTask = this.workspace.authority(name);
    if (prepared) checkTask(prepared.task);
    else parseWorkflowTemplate(source, this.workspace.workflows);
    const claim = this.claim(binding);
    if (claim?.state === 'completed') return claim.result as Submission;
    if (claim?.state !== 'new')
      throw new RpcFault(
        'driver_busy',
        'Submission needs explicit reconciliation; not resubmitted',
      );
    const dataDir = join(this.workspace.root, 'runs', runId);
    const ref = join(this.workspace.root, 'bindings', runId);
    const exclusive = { flag: 'wx', mode: 0o600, flush: true } as const;
    if (rerunOf) writeFileSync(`${ref}.rerun`, rerunOf, exclusive);
    writeFileSync(ref, name, exclusive);
    options?.accepted?.(runId);
    // Task-backed profiles are rechecked by checkTask. A plain preset has no task manifest.
    if (!prepared) {
      const current = this.workspace.currentProfiles().get(name);
      if (!current || digest(current) !== digest(profile))
        throw new RpcFault('stale_conflict', 'Profile changed before dispatch');
    }
    const status = await executeWorkflowHost({
      action: 'run',
      workflows: this.workspace.workflows,
      expectedProfile,
      ...(prepared ? { prepared, checkTask } : {}),
      runId,
      dataDir,
      config,
      policyPath,
      runners,
    });
    const response = { engine: 'langgraph' as const, runId, status };
    this.receipts.finishTask(binding, response);
    return response;
  }

  async decide(runId: string, approval: string, decision: 'approve' | 'reject', key: string) {
    const { owner } = this.workspace.binding(runId);
    const binding = {
      key: digest(['stdio/decision/v1', runId, key]),
      inputDigest: digest([approval, decision]),
      manifestDigest: digest(runId),
    };
    const previous = this.claim(binding, false);
    if (previous?.state === 'completed') return previous.result;
    if (previous) throw new RpcFault('driver_busy', 'Decision needs reconciliation; not reapplied');
    const status = await executeWorkflowHost({
      action: 'decide',
      approval,
      decision,
      ...owner,
      claimDecision: () => {
        if (this.claim(binding)?.state !== 'new') throw new RpcFault('driver_busy');
      },
    });
    this.receipts.finishTask(binding, status);
    return status;
  }
}
