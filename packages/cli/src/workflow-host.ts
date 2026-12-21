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
import { parseArgs } from 'node:util';
import { type ArtifactPointer, canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  admittedAgent,
  admittedRunner,
  BlobStore,
  bugTriageWorkerOperations,
  type CompilerSeed,
  compilerOptWorkerOperations,
  createBugTriageGraph,
  createCompilerOptGraph,
  createHostCompiler,
  createLocalWorker,
  deploymentOf,
  FileLock,
  linkWorkflowRun,
  loadHostPolicy,
  MemoryHost,
  type MemoryManifest,
  type MemoryPolicy,
  MemoryRun,
  type MemoryRunRequest,
  ReceiptStore,
  type RoundEvidence,
  RoundReader,
  type RunnerGrants,
  readMemoryActivity,
  recordMemoryActivity,
  reviewAgent,
  type Suggestion,
  validateRunnerCredentials,
  type WorkflowWorker,
  workflowWorker,
} from '@adf/runtime/host';
import { Command, type StateSnapshot } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import {
  bindRunners,
  type Descriptor,
  type Fingerprints,
  type prepareTask,
  readWorkflow,
  type Steps,
  workerNodes,
} from './workflow-definition.js';

export type { Descriptor } from './workflow-definition.js';
export { runnerBindings } from './workflow-definition.js';

import type { ForkPoint, ForkRequest } from './exploration.js';
import { type TaskManifest, taskSummary } from './task-request.js';
import { choice } from './templates/validation.js';
import { compilerSpec, inspectGraph } from './workflow-inspection.js';

const version = 'adf.workflow-manifest/v1';
const usage =
  'adf run --config FILE --data-dir DIR --policy FILE [--run-id ID]\n' +
  'adf status|resume|cancel --data-dir DIR --policy FILE\n' +
  'adf decide --data-dir DIR --policy FILE --approval ID --outcome approve|reject\n' +
  'adf web --data-dir DIR --policy FILE [--open] [--allow-resume] [--allow-decisions] [--allow-cancel]\n' +
  'adf web --registry FILE --data-dir DIR [--allow-run] [--allow-views] [--allow-guidance] [--allow-explore] [--allow-resume] [--allow-decisions] [--allow-cancel]\n' +
  'adf serve-stdio --registry FILE --data-dir DIR\n' +
  'adf run ticket-import --data-dir DIR [--resume] [--parallel-validation]\n' +
  `Agents require --runner-executable ID=ABSOLUTE_PATH.\n`;

export function parseRunnerFlags(flags: readonly string[] = []): RunnerGrants {
  const runners = new Map<string, { executable: string }>();
  for (const flag of flags) {
    const split = flag.indexOf('=');
    if (split < 1) throw new Error('Expected ID=ABSOLUTE_PATH');
    const id = flag.slice(0, split);
    admittedRunner(id);
    if (runners.has(id)) throw new Error('Duplicate runner grant');
    runners.set(id, { executable: flag.slice(split + 1) });
  }
  return Object.fromEntries(runners);
}

function memoryRequest(
  descriptor: Descriptor,
  runId: string,
  task?: TaskManifest,
): MemoryRunRequest | undefined {
  const { steps, source } = descriptor;
  const roles =
    steps.kind === 'compiler-opt'
      ? { generate: steps.generate }
      : { diagnose: steps.nodes.diagnose, fix: steps.nodes.fix };
  if (!Object.values(roles).some(node => node.config.memory !== undefined)) return;
  return { runId, workflow: steps.kind, roles, taskDigest: task?.inputDigest ?? source.digest };
}

async function freezeMemory(
  descriptor: Descriptor,
  owner: MemoryPolicy | undefined,
  blobs: BlobStore,
  task?: TaskManifest,
  inherited?: MemoryManifest,
) {
  const request = memoryRequest(descriptor, randomUUID(), task);
  if (!request) return;
  if (!owner) throw new Error('Memory requires an owner policy');
  const project = MemoryHost.open(owner, undefined, recordMemoryActivity(blobs.dataDir));
  try {
    const run = inherited
      ? await project.inherit(request, inherited, blobs)
      : await project.freeze(request, blobs);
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
  task?: TaskManifest,
) {
  const request = memoryRequest(descriptor, pinned?.runId ?? '', task);
  if (!request && !pinned) return;
  if (!request || !pinned || !owner) throw new Error('Missing or unexpected memory manifest');
  // Approvals, status and retries only consult the immutable run. Open the project on feedback.
  return new MemoryRun(
    owner,
    request,
    pinned,
    blobs,
    readOnly
      ? undefined
      : async feedback => {
          const project = MemoryHost.open(owner, undefined, recordMemoryActivity(blobs.dataDir));
          try {
            project.assertFrozen(request, pinned);
            return await project.observe(feedback);
          } finally {
            project.close();
          }
        },
  );
}

type Action = 'run' | 'status' | 'resume' | 'decide' | 'cancel';
type ReviewArgs = {
  action: Action;
  approval?: string;
  decision?: 'approve' | 'reject';
  claimDecision?: () => void;
};

function decisionBinding(runId: string, manifestDigest: string, value: unknown) {
  return { key: runId, inputDigest: digest(value), manifestDigest };
}

async function advanceReview(
  snapshot: StateSnapshot,
  { action, approval, decision, claimDecision }: ReviewArgs,
  saver: SqliteSaver,
  config: { configurable: { thread_id: string } },
  receipts: ReceiptStore,
  runId: string,
  manifestDigest: string,
  invoke: (resume: Record<string, unknown> | null) => Promise<unknown>,
) {
  const waiting = snapshot.tasks.flatMap(task => task.interrupts);
  if (waiting.length > 1) throw new Error('Workflow host supports one approval per checkpoint');
  const gate = waiting[0];
  if (action === 'decide' && (!gate || gate.id !== approval))
    throw new RpcFault('stale_conflict', 'Stale approval');
  if (gate) {
    if (!gate.id) throw new Error('Approval has no interrupt identity');
    const binding = decisionBinding(runId, manifestDigest, gate.value);
    const revision = gate.id;
    if (decision) {
      if (claimDecision && receipts.readDecision(binding, revision))
        throw new RpcFault('stale_conflict', 'Decision already recorded. Resume the run.');
      claimDecision?.();
      receipts.recordDecision(binding, revision, decision);
    }
    const recorded = receipts.readDecision(binding, revision);
    if (recorded) {
      const response = { ...(gate.value as object), decision: recorded };
      const tuple = await saver.getTuple(config);
      const approvalWrites =
        tuple?.pendingWrites?.filter(([, channel]) => channel === '__resume__') ?? [];
      if (approvalWrites.length > 0) {
        const contains = approvalWrites.flatMap(([, , values]) =>
          Array.isArray(values) ? values : [values],
        );
        if (!contains.some(value => canonicalJson(value) === canonicalJson(response))) {
          throw new Error('Approval requires reconciliation; no action was repeated');
        }
        await invoke(null);
      } else {
        await invoke({ [gate.id]: response });
      }
    }
  } else if (snapshot.next.length) {
    await invoke(null);
  }
}

async function triage(
  descriptor: Descriptor & { steps: Extract<Steps, { kind: 'bug-triage' }> },
  port: WorkflowWorker,
  saver: SqliteSaver,
  receipts: ReceiptStore,
  runId: string,
  manifestDigest: string,
  request: ReviewArgs,
  memory?: MemoryRun,
) {
  const { action } = request;
  const graph = createBugTriageGraph(
    bugTriageWorkerOperations(port, descriptor.steps.nodes, memory ? { memory } : {}),
    saver,
  );
  const config = {
    configurable: { thread_id: runId },
    durability: 'sync' as const,
    recursionLimit: 3 * descriptor.maxIterations + 10,
  };
  let snapshot = await graph.getState(config);
  if (!snapshot.config.configurable?.checkpoint_id && (action === 'run' || action === 'resume')) {
    const source = await port.recordIdentity(descriptor.source);
    await graph.invoke({ runId, source, maxIterations: descriptor.maxIterations }, config);
    snapshot = await graph.getState(config);
  } else if (action === 'resume' || action === 'decide') {
    await advanceReview(snapshot, request, saver, config, receipts, runId, manifestDigest, resume =>
      graph.invoke(resume ? new Command({ resume }) : null, config),
    );
    snapshot = await graph.getState(config);
  }
  const gate = snapshot.tasks.flatMap(task => task.interrupts)[0];
  return {
    snapshot,
    history: () => graph.getStateHistory(config, { limit: config.recursionLimit + 2 }),
    result: {
      runId,
      workflow: descriptor.steps.kind,
      status: gate ? 'waiting_approval' : (snapshot.values.outcome ?? 'pending'),
      ...(!gate && snapshot.next.length === 1 ? { nextStage: snapshot.next[0] } : {}),
      ...(gate
        ? {
            approval: {
              id: gate.id,
              value: gate.value,
              ...(!reviewAgent(gate.value) && snapshot.values.diagnosis
                ? { diagnosis: await port.resolveIdentity(snapshot.values.diagnosis) }
                : {}),
            },
          }
        : {}),
      ...(snapshot.values.candidate &&
      ['verified', 'budget_exhausted'].includes(snapshot.values.outcome)
        ? { candidate: await port.resolveIdentity(snapshot.values.candidate) }
        : {}),
    },
  };
}

async function optimize(
  descriptor: Descriptor & { steps: Extract<Steps, { kind: 'compiler-opt' }> },
  port: WorkflowWorker,
  saver: SqliteSaver,
  blobs: BlobStore,
  runId: string,
  receipts: ReceiptStore,
  manifestDigest: string,
  request: ReviewArgs,
  memory?: MemoryRun,
  seed?: CompilerSeed,
) {
  const { action } = request;
  const { steps } = descriptor;
  const graph = createCompilerOptGraph(
    compilerOptWorkerOperations(port, blobs, steps, memory ? { memory } : {}),
    saver,
    seed ? { start: seed } : {},
  );
  const config = {
    configurable: { thread_id: runId },
    durability: 'sync' as const,
    recursionLimit: 3 * descriptor.maxIterations + 10,
  };
  let snapshot = await graph.getState(config);
  if (!snapshot.config.configurable?.checkpoint_id && (action === 'run' || action === 'resume')) {
    await port.recordIdentity(descriptor.source);
    if (seed) {
      await port.recordIdentity(seed.baseline);
      if (seed.incumbent) {
        if (!seed.report) throw new Error('Missing archived evaluation');
        await port.recordIdentity(seed.incumbent.candidate.ref);
        await port.recordIdentity(seed.report);
      }
    }
    await graph.invoke({ spec: compilerSpec(descriptor, runId) }, config);
  } else if (action === 'resume' || action === 'decide') {
    await advanceReview(snapshot, request, saver, config, receipts, runId, manifestDigest, resume =>
      graph.invoke(resume ? new Command({ resume }) : null, config),
    );
  }
  snapshot = await graph.getState(config);
  const gate = snapshot.tasks.flatMap(task => task.interrupts)[0];
  return {
    snapshot,
    history: () => graph.getStateHistory(config, { limit: config.recursionLimit + 2 }),
    result: {
      runId,
      workflow: steps.kind,
      status: gate ? 'waiting_approval' : (snapshot.values.endReason ?? 'pending'),
      ...(gate ? { approval: { id: gate.id, value: gate.value, diagnosis: undefined } } : {}),
      ...(snapshot.next.length === 1 ? { nextStage: snapshot.next[0] } : {}),
      ...(snapshot.values.incumbent ? { winner: snapshot.values.incumbent } : {}),
      ...(snapshot.values.consumed ? { consumed: snapshot.values.consumed } : {}),
    },
  };
}

function delivery(
  workflow: Descriptor,
  result: Awaited<ReturnType<typeof optimize> | ReturnType<typeof triage>>['result'],
  snapshot: StateSnapshot,
) {
  const end = snapshot.next.length === 0 && Boolean(snapshot.config.configurable?.checkpoint_id);
  const rounds = typeof snapshot.values.iteration === 'number' ? snapshot.values.iteration : 0;
  const usage = { rounds };
  const finish = (
    output?: { digest: string },
    metrics?: Readonly<Record<string, number>>,
    targetMet?: boolean,
  ) => ({
    usage,
    state: !end ? ('running' as const) : output ? ('delivered' as const) : ('failed' as const),
    ...(output && end ? { artifact: output.digest } : {}),
    ...(metrics && end ? { metrics } : {}),
    ...(targetMet === undefined || !end ? {} : { targetMet }),
  });
  if (result.workflow === 'bug-triage')
    return finish(result.status === 'verified' ? result.candidate : undefined);
  if (!result.consumed || !result.winner) return finish();
  if (
    result.consumed.digest !== result.winner.candidate.ref.digest ||
    !result.winner.evaluation.hardPassed
  )
    throw new Error('Invalid delivered evaluation');
  const target =
    workflow.steps.kind === 'compiler-opt' && workflow.steps.threshold !== undefined
      ? result.status === 'target_met'
      : undefined;
  return finish(result.consumed, result.winner.evaluation.metrics, target);
}

export async function executeWorkflowCli(args: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      config: { type: 'string' },
      'data-dir': { type: 'string' },
      policy: { type: 'string' },
      'run-id': { type: 'string' },
      'runner-executable': { type: 'string', multiple: true },
      approval: { type: 'string' },
      outcome: { type: 'string' },
    },
  });
  if (parsed.values.help || parsed.positionals.length === 0) {
    const { taskUsage } = await import('./task-cli.js');
    process.stdout.write(usage + taskUsage);
    return 0;
  }
  if (parsed.positionals.length !== 1) throw new Error('Expected one workflow host operation');
  const action = choice(parsed.positionals[0], 'operation', [
    'run',
    'status',
    'resume',
    'decide',
    'cancel',
  ] as const);
  const { config, policy: policyPath, approval, outcome } = parsed.values;
  if (!parsed.values['data-dir'] || !policyPath)
    throw new Error('Workflow host requires --data-dir and --policy');
  if ((action === 'run') !== Boolean(config) || (action !== 'run' && parsed.values['run-id']))
    throw new Error('Only run accepts --config and --run-id');
  if (action === 'decide' ? !approval || !outcome : approval || outcome)
    throw new Error('Only decide requires --approval and --outcome');
  const decision =
    outcome === undefined ? undefined : choice(outcome, 'outcome', ['approve', 'reject'] as const);
  const result = await executeWorkflowHost({
    action,
    policyPath,
    dataDir: parsed.values['data-dir'],
    ...(config === undefined ? {} : { config }),
    ...(parsed.values['run-id'] === undefined ? {} : { runId: parsed.values['run-id'] }),
    ...(approval === undefined ? {} : { approval }),
    ...(decision === undefined ? {} : { decision }),
    runners: parseRunnerFlags(parsed.values['runner-executable']),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

export interface WorkflowHostRequest extends ReviewArgs {
  readonly policyPath: string;
  readonly dataDir: string;
  readonly config?: string;
  /** Checked against the files actually parsed and executable bindings used for this run. */
  readonly expectedProfile?: string;
  readonly prepared?: ReturnType<typeof prepareTask>;
  readonly checkTask?: (task: TaskManifest) => void;
  readonly runId?: string;
  readonly runners?: RunnerGrants;
}

/** Shared by the trusted local CLI and owner-configured stdio transport. */
export async function executeWorkflowHost(request: WorkflowHostRequest) {
  return (await performWorkflow(request)).status;
}

export type WorkflowOwner = Pick<
  WorkflowHostRequest,
  'dataDir' | 'policyPath' | 'runners' | 'runId' | 'checkTask'
>;

/** Reuse executable digests only while inspecting one local workspace. Writes always hash afresh. */
export class WorkflowInspector {
  private readonly fingerprints: Fingerprints = new Map();

  /** Recheck earlier evaluations on demand without publishing private round artifacts. */
  async beforeGuidance(owner: WorkflowOwner, call: number) {
    const { inspection } = await performWorkflow(
      { ...owner, action: 'status' },
      { history: true, analysis: true, fingerprints: this.fingerprints },
    );
    const history = inspection?.history;
    if (!history?.rounds || history.partial || history.rounds.length < call - 1) return;
    const winner = history.rounds
      .slice(0, call - 1)
      .reverse()
      .find(round => round.selected);
    const metric = inspection?.objective?.metric;
    return { qualified: Boolean(winner), score: metric ? winner?.metrics?.[metric] : undefined };
  }

  async read(owner: WorkflowOwner, history = false) {
    const { status, inspection } = await performWorkflow(
      { ...owner, action: 'status' },
      { history, fingerprints: this.fingerprints },
    );
    if (!inspection) throw new Error('Workflow state unavailable');
    return { status, inspection };
  }
}

export async function historicalPoint(
  owner: WorkflowOwner,
  request: ForkRequest,
): Promise<ForkPoint> {
  let point: ForkPoint | undefined;
  const { inspection } = await performWorkflow(
    { ...owner, action: 'status' },
    {
      history: true,
      fingerprints: new Map(),
      capture: {
        round: request.round,
        state: request.mode === 'state',
        record: match => {
          point = match;
        },
      },
    },
  );
  if (!point || !inspection?.history || inspection.history.partial || owner.runId !== request.runId)
    throw new RpcFault('stale_conflict', 'Verified historical round unavailable');
  return point;
}

async function performWorkflow(
  request: WorkflowHostRequest,
  inspect?: {
    history: boolean;
    analysis?: boolean;
    fingerprints: Fingerprints;
    capture?: { round: number; state: boolean; record: (point: ForkPoint) => void };
  },
) {
  const { action, policyPath, dataDir, config } = request;
  if ((action === 'run') !== Boolean(config)) throw new Error('Run requires its admitted profile');
  const policy = loadHostPolicy(policyPath);
  const runners = request.runners ?? {};
  if (deploymentOf(policy) !== 'standard')
    throw new Error('Agent requires an explicit standard owner policy');
  validateRunnerCredentials(policy.debugCredentials, runners);
  const bindings = bindRunners(runners, action === 'status' ? inspect?.fingerprints : undefined);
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
    return readWorkflow(file, source, runners, policy.memory);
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
  const marker = join(dir, 'workflow-manifest.json');
  if (!initial && (!existsSync(marker) || !lstatSync(marker).isFile()))
    throw new Error('Not a workflow directory. Use a new state directory.');
  const receiptPath = join(dir, 'receipts.sqlite');
  if (!initial) {
    if (!existsSync(receiptPath)) throw new Error('Missing receipts. Use a new state directory.');
    ReceiptStore.assertFormat(receiptPath);
  }
  const readOnly = action === 'status' || action === 'cancel';
  const lock = readOnly ? undefined : FileLock.tryAcquire(join(dir, 'host.lock'));
  if (!readOnly && !lock)
    throw new RpcFault('driver_busy', 'Workflow directory has an active owner');
  try {
    const blobs = new BlobStore(dir, [], readOnly);
    if (initial) {
      for (const value of initial.assets.blobs.values())
        await blobs.putBytes(value.bytes, value.digest);
      if (
        workerNodes(initial.descriptor.steps).some(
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
        request.prepared?.inheritedMemory,
      );
      const manifest = {
        version,
        workflow: initial.descriptor,
        policyDigest,
        runId: requestedId,
        runners: bindings,
        ...(memory ? { memory } : {}),
        ...(request.prepared ? { task: request.prepared.task } : {}),
      };
      writeFileSync(marker, canonicalJson(manifest), { flag: 'wx', mode: 0o600, flush: true });
    }
    const manifest = JSON.parse(readFileSync(marker, 'utf8')) as {
      version: string;
      workflow: Descriptor;
      policyDigest: string;
      runId: string;
      runners: typeof bindings;
      memory?: MemoryManifest;
      task?: TaskManifest;
    };
    if (
      manifest.version !== version ||
      (request.runId !== undefined && manifest.runId !== request.runId) ||
      manifest.policyDigest !== policyDigest ||
      canonicalJson(manifest.runners) !== canonicalJson(bindings)
    )
      throw new Error('Workflow host version or policy changed; refusing to resume');
    const { workflow, runId } = manifest;
    if (!readOnly) linkWorkflowRun(dir, workflow.steps.kind);
    const manifestDigest = digest(manifest);
    const graphPath = join(dir, 'graph.sqlite');
    if (readOnly && !existsSync(graphPath)) throw new Error('Graph has not initialized');
    const receipts = new ReceiptStore(receiptPath, action === 'status');
    try {
      const memoryKey = digest(['adf.memory-run/v1', runId]);
      const { task } = manifest;
      const pinned = manifest.memory || workflow.releases || task;
      if (initial && pinned) receipts.recordArtifact(memoryKey, manifestDigest);
      if (receipts.artifactDescriptor(memoryKey) !== (pinned ? manifestDigest : undefined))
        throw new Error('Workflow memory manifest changed or release pin invalid');
      if (task && (task.version !== 'adf.task/v1' || task.budget.rounds !== workflow.maxIterations))
        throw new Error('Invalid task manifest');
      const checkTask = () => {
        if (!task) return;
        if (!request.checkTask)
          throw new Error('Task execution requires the original owner registry');
        request.checkTask(task);
      };
      if (!readOnly) checkTask();
      const memory = restoreMemory(workflow, policy.memory, manifest.memory, blobs, readOnly, task);
      const guidance = task?.guidance
        ? receipts.guidance(runId, task.guidance, Boolean(initial))
        : undefined;
      if (initial && request.prepared?.suggestion) {
        if (!guidance) throw new Error('No recipient for the exploration');
        guidance.send({ ...request.prepared.suggestion, key: 'branch-start/v1' });
      }
      const memoryStatus = (terminal = false) => ({
        ...(guidance ? { guidance: guidance.read(terminal) } : {}),
        ...(task ? { task: taskSummary(task) } : {}),
        ...(workflow.releases ? { releases: workflow.releases } : {}),
        ...(memory
          ? {
              memory: { runId: memory.manifest.runId, roles: memory.status() },
              memoryActivity: readMemoryActivity(dir, memory.manifest),
            }
          : {}),
      });
      const worker = createLocalWorker(
        createHostCompiler(blobs, runners, memory),
        policy,
        blobs,
        receipts,
        runners,
        task?.inputs,
      );
      let evidence = await worker.queryRun(runId);
      if (action === 'cancel') {
        if (!evidence.cancellation) {
          const current: { status: string } = await executeWorkflowHost({
            ...request,
            action: 'status',
          });
          if (current.status !== 'pending' && current.status !== 'waiting_approval')
            throw new RpcFault('stale_conflict', 'Run is already terminal');
        }
        await worker.cancelRun(runId);
        evidence = await worker.queryRun(runId);
      }
      const cancelled = evidence.cancellation;
      if (cancelled && action !== 'cancel' && action !== 'status')
        throw new RpcFault('stale_conflict', 'Run is fenced by cancellation');
      const cancellation = cancelled && {
        runId,
        workflow: workflow.steps.kind,
        status: cancelled,
        nextStage: undefined,
        approval: undefined,
      };
      if (cancellation && action === 'cancel') guidance?.close();
      if (cancellation && !inspect) {
        return {
          status: { ...cancellation, executions: evidence.executions, ...memoryStatus(true) },
          inspection: undefined,
        };
      }
      const saver = SqliteSaver.fromConnString(graphPath);
      try {
        if (readOnly) saver.db.pragma('query_only=ON');
        else {
          saver.db.pragma('journal_mode=WAL');
          saver.db.pragma('synchronous=FULL');
        }
        const port = workflowWorker(
          readOnly ? undefined : worker,
          receipts,
          blobs,
          runId,
          manifestDigest,
          memory,
          task
            ? {
                inputs: task.inputs,
                autonomous: task.autonomous,
                check: checkTask,
                ...(guidance ? { guidance } : {}),
              }
            : undefined,
        );
        const { result, snapshot, history } =
          workflow.steps.kind === 'bug-triage'
            ? await triage(
                { ...workflow, steps: workflow.steps },
                port,
                saver,
                receipts,
                runId,
                manifestDigest,
                request,
                memory,
              )
            : await optimize(
                { ...workflow, steps: workflow.steps },
                port,
                saver,
                blobs,
                runId,
                receipts,
                manifestDigest,
                request,
                memory,
                task?.seed,
              );
        const terminal =
          Boolean(cancellation) ||
          (snapshot.next.length === 0 && result.status !== 'pending' && !result.approval);
        if (terminal && !readOnly) guidance?.close();
        const rounds = new RoundReader(
          runId,
          port,
          receipts,
          blobs,
          task?.inputs.find(input => input.entry)?.sha256,
          task?.seed,
        );
        const delivered = task && !cancellation ? delivery(workflow, result, snapshot) : undefined;
        let strategy: RoundEvidence['strategy'];
        if (delivered?.state === 'delivered') {
          if (workflow.steps.kind === 'compiler-opt')
            strategy = await rounds.confirmDelivery(
              snapshot.values,
              compilerSpec(workflow, runId),
              workflow.steps,
            );
          else strategy = await rounds.confirmRepair(snapshot.values, workflow.steps.nodes);
        }
        // A decision can be durable even when the checkpoint has not advanced yet.
        const gate = inspect && !cancellation ? result.approval : undefined;
        const decided =
          gate?.id &&
          receipts.readDecision(decisionBinding(runId, manifestDigest, gate.value), gate.id);
        return {
          status: {
            ...(cancellation ?? result),
            ...memoryStatus(terminal),
            ...(delivered ? { delivery: delivered } : {}),
            ...(task?.evidence && strategy ? { strategy } : {}),
            executions: (await worker.queryRun(runId)).executions,
          },
          inspection: inspect
            ? {
                ...(await inspectGraph(
                  workflow,
                  snapshot,
                  inspect.history ? history() : undefined,
                  inspect.history && task && (task.evidence || inspect.analysis)
                    ? {
                        reader: rounds,
                        runId,
                        ...(inspect.capture
                          ? {
                              capture: {
                                ...inspect.capture,
                                record: match =>
                                  inspect.capture?.record({
                                    ...match,
                                    workflow,
                                    task,
                                    ...(manifest.memory ? { memory: manifest.memory } : {}),
                                  }),
                              },
                            }
                          : {}),
                        includeSource: !task.inputs.some(
                          input => input.entry && input.mode === 'reference',
                        ),
                      }
                    : undefined,
                )),
                ...(task
                  ? {
                      source: task.inputDigest,
                      definition: task.revision,
                      ...(task.conditions
                        ? {
                            conditions: digest([
                              task.inputDigest,
                              task.conditions,
                              manifest.policyDigest,
                              manifest.runners,
                              manifest.memory?.snapshots ?? null,
                            ]),
                          }
                        : {}),
                      launches: receipts.launches(runId).reduce(
                        (usage, row) => {
                          usage.processes += row.count;
                          if (admittedAgent(row)) usage.agents += row.count;
                          return usage;
                        },
                        { processes: 0, agents: 0 },
                      ),
                    }
                  : {}),
                ...(decided ? { decisionRecorded: true } : {}),
              }
            : undefined,
        };
      } finally {
        saver.db.close();
      }
    } finally {
      receipts.close();
    }
  } finally {
    lock?.release();
  }
}

export async function suggestWorkflow(owner: WorkflowOwner, suggestion: Suggestion) {
  const status = await executeWorkflowHost({ ...owner, action: 'status' });
  const { guidance, runId } = status;
  if (!guidance) throw new RpcFault('invalid_params', 'No suggestion recipients');
  const receipts = new ReceiptStore(join(owner.dataDir, 'receipts.sqlite'));
  try {
    const store = receipts.guidance(runId, guidance.roles);
    // A crash after the terminal checkpoint but before closing the inbox must not reopen it.
    if (guidance.closed) store.close();
    return store.send(suggestion);
  } finally {
    receipts.close();
  }
}

export type WorkflowHostStatus = Awaited<ReturnType<typeof executeWorkflowHost>>;

/** Export only artifacts published by the status result, not arbitrary CAS objects. */
type PublishedOutput = { kind: 'candidate' | 'report' | 'result'; ref: ArtifactPointer };
export function workflowOutputs(status: WorkflowHostStatus): PublishedOutput[] {
  if (status.task && (!('delivery' in status) || status.delivery?.state !== 'delivered')) return [];
  if ('candidate' in status && status.candidate)
    return [{ kind: 'candidate', ref: status.candidate }];
  if (!('winner' in status) || !status.winner) return [];
  const outputs: PublishedOutput[] = [
    { kind: 'candidate', ref: status.winner.candidate.ref },
    { kind: 'report', ref: status.winner.evaluation.ref },
  ];
  if ('consumed' in status && status.consumed)
    outputs.push({ kind: 'result', ref: status.consumed });
  return outputs.filter(
    (item, index) => outputs.findIndex(other => other.ref.digest === item.ref.digest) === index,
  );
}
