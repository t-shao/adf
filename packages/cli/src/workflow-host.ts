import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type ArtifactPointer,
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
} from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  admittedAgent,
  admittedRunner,
  BlobStore,
  bugTriageWorkerOperations,
  compilerOptWorkerOperations,
  createBugTriageGraph,
  createCompilerOptGraph,
  createHostCompiler,
  createLocalWorker,
  deploymentOf,
  ExecutionDeclined,
  FileLock,
  linkWorkflowRun,
  loadHostPolicy,
  MemoryHost,
  type MemoryManifest,
  type MemoryPolicy,
  MemoryRun,
  type MemoryRunRequest,
  ReceiptStore,
  type RunnerGrants,
  readMemoryActivity,
  recordMemoryActivity,
  resolveRunnerRole,
  reviewAgent,
  validateRunnerCredentials,
  type WorkerPort,
  type WorkflowWorker,
} from '@adf/runtime/host';
import { Command, interrupt, type StateSnapshot } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { TemplateAssets } from './templates/assets.js';
import { bugTriageExecutionNodes } from './templates/bug-triage.js';
import { compilerOptExecution } from './templates/compiler-opt.js';
import { choice, object, positiveInteger, validateJson } from './templates/validation.js';
import { parseTemplateYaml } from './templates/yaml.js';

const version = 'adf.workflow-manifest/v1';
const usage =
  'adf run --config FILE --data-dir DIR --policy FILE [--run-id ID]\n' +
  'adf status|resume|cancel --data-dir DIR --policy FILE\n' +
  'adf decide --data-dir DIR --policy FILE --approval ID --outcome approve|reject\n' +
  'adf web --data-dir DIR --policy FILE [--open] [--allow-decisions] [--allow-cancel]\n' +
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

export function runnerBindings(runners: RunnerGrants) {
  return Object.fromEntries(
    Object.entries(runners).map(([id, { executable }]) => {
      const { version } = admittedRunner(id);
      if (!executable || resolve(executable) !== executable || !lstatSync(executable).isFile())
        throw new Error('Agent requires an absolute path to a regular executable');
      return [id, { version, executable, digest: executableFingerprint(executable) }];
    }),
  );
}

function readWorkflow(path: string, runners: RunnerGrants, owner?: MemoryPolicy) {
  const file = resolve(path);
  const config = parseTemplateYaml(readFileSync(file, 'utf8'));
  validateJson(config);
  const raw = object(config, 'config');
  const kind = choice(raw.template, 'template', ['bug-triage', 'compiler-opt'] as const);
  object(config, 'config', [
    'template',
    'budget',
    'input',
    'parameters',
    'runMode',
    ...(kind === 'bug-triage'
      ? ['reproduce', 'diagnose', 'fix', 'verify']
      : ['generator', 'evalSpec', 'routerThreshold']),
  ]);
  if (raw.runMode !== undefined && raw.runMode !== 'debug')
    throw new Error('Workflow host requires debug mode');
  if (Object.keys(object(raw.parameters ?? {}, 'parameters')).length)
    throw new Error('Workflow host does not support extra template parameters yet');
  const maxIterations = positiveInteger(
    object(raw.budget, 'budget', ['maxIterations']).maxIterations,
    'maxIterations',
  );
  if (maxIterations > 64) throw new Error('Workflow budget cannot exceed 64 iterations');
  const assets = new TemplateAssets({
    resolveRelease(role, node, id) {
      if (!owner) throw new Error('RSI release requires an owner project');
      const project = MemoryHost.open(owner);
      try {
        return project.rsi.resolve({ workflow: kind, role, node }, id);
      } finally {
        project.close();
      }
    },
    readFile: input => {
      const resolved = resolve(dirname(file), input);
      if (!lstatSync(resolved).isFile()) throw new Error('Template asset must be a regular file');
      return readFileSync(resolved);
    },
  });
  const source = assets.entry(raw.input);
  const steps =
    kind === 'bug-triage'
      ? ({ kind, nodes: bugTriageExecutionNodes(raw, assets) } as const)
      : ({ kind, ...compilerOptExecution(raw, assets) } as const);
  for (const node of workerNodes(steps)) {
    const role = resolveRunnerRole(node.runner, runners);
    if (
      !role ||
      (role === 'agent' &&
        (!('executable' in node.config) ||
          node.config.executable !== runners[node.runner.id]?.executable))
    )
      throw new Error('Unsupported runner or executable missing from the workflow host grant');
  }
  const pins = Object.keys(assets.releases).length ? { releases: assets.releases } : {};
  return { descriptor: { source, maxIterations, steps, ...pins }, assets };
}
type Descriptor = ReturnType<typeof readWorkflow>['descriptor'];
type Steps = Descriptor['steps'];
function workerNodes(steps: Steps) {
  return steps.kind === 'bug-triage'
    ? Object.values(steps.nodes)
    : [steps.prepareBaseline, steps.generate, steps.evaluate, steps.consumeWinner];
}

function memoryRequest(descriptor: Descriptor, runId: string): MemoryRunRequest | undefined {
  const { steps, source } = descriptor;
  const roles =
    steps.kind === 'compiler-opt'
      ? { generate: steps.generate }
      : { diagnose: steps.nodes.diagnose, fix: steps.nodes.fix };
  if (!Object.values(roles).some(node => node.config.memory !== undefined)) return;
  return { runId, workflow: steps.kind, roles, taskDigest: source.digest };
}

async function freezeMemory(
  descriptor: Descriptor,
  owner: MemoryPolicy | undefined,
  blobs: BlobStore,
) {
  const request = memoryRequest(descriptor, randomUUID());
  if (!request) return;
  if (!owner) throw new Error('Memory requires an owner policy');
  const project = MemoryHost.open(owner, undefined, recordMemoryActivity(blobs.dataDir));
  try {
    return (await project.freeze(request, blobs)).manifest;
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
) {
  const request = memoryRequest(descriptor, pinned?.runId ?? '');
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

function pointerKey(ref: ArtifactPointer): string {
  return digest([ref.id, ref.version, ref.digest]);
}

function workflowWorker(
  runner: WorkerPort | undefined,
  receipts: ReceiptStore,
  blobs: BlobStore,
  runId: string,
  manifestDigest: string,
  memory?: MemoryRun,
): WorkflowWorker {
  const record = async (artifact: ArtifactRef) => {
    const { digest: descriptor } = await blobs.putBytes(Buffer.from(canonicalJson(artifact)));
    receipts.recordArtifact(pointerKey(artifact), descriptor);
    return descriptor;
  };
  const load = (identity: string): ArtifactRef => {
    const artifact = JSON.parse(blobs.read(identity, 64 * 1024).toString()) as ArtifactRef;
    if (receipts.artifactDescriptor(pointerKey(artifact)) !== identity)
      throw new Error('Unknown artifact descriptor');
    return artifact;
  };
  return {
    async executeStep(request) {
      if (!runner) throw new Error('Status cannot execute steps');
      let expectedEnvelopeDigest: string | undefined;
      const agent = admittedAgent(request.node.runner);
      if (agent) {
        const { promptRef, skills, memories, executable, model, sandbox } = request.node.config;
        const asset = (ref: unknown) => {
          if (
            !ref ||
            typeof ref !== 'object' ||
            !('digest' in ref) ||
            typeof ref.digest !== 'string'
          )
            throw new Error('Missing agent approval asset');
          return blobs.read(ref.digest, 64 * 1024).toString('utf8');
        };
        expectedEnvelopeDigest = runner.previewEnvelopeDigest({
          ...request,
          runId,
          manifestDigest,
        });
        const requestReview = {
          kind: 'agent_execution',
          runner: agent,
          step: request.role,
          executable,
          model: model ?? `${agent.id} default`,
          permissions: sandbox,
          inputs: Object.keys(request.inputs),
          prompt: asset(promptRef),
          ...(Array.isArray(skills) && skills.length ? { skills: skills.map(asset) } : {}),
          memories: [
            ...(Array.isArray(memories) ? memories.map(asset) : []),
            ...(memory && request.node.config.memory ? [memory.preview(request.role)] : []),
          ],
          envelopeDigest: expectedEnvelopeDigest,
          binding: digest([manifestDigest, request, expectedEnvelopeDigest]),
        };
        const response: unknown = interrupt(requestReview);
        if (!response || typeof response !== 'object' || !('decision' in response))
          throw new Error('Invalid agent execution approval');
        const { decision, ...choice } = response;
        if (canonicalJson(choice) !== canonicalJson(requestReview))
          throw new Error('Agent approval does not match the exact execution');
        if (decision === 'reject') throw new ExecutionDeclined();
        if (decision !== 'approve') throw new Error('Invalid agent execution approval');
      }
      const result = await runner.executeStep({
        ...request,
        runId,
        manifestDigest,
        ...(expectedEnvelopeDigest === undefined ? {} : { expectedEnvelopeDigest }),
      });
      for (const artifact of Object.values(result.outputs)) await record(artifact);
      return result;
    },
    resolveArtifact: async pointer => {
      const identity = receipts.artifactDescriptor(pointerKey(pointer));
      if (!identity) throw new Error('Unknown artifact');
      return load(identity);
    },
    resolveIdentity: async identity => load(identity),
    recordIdentity: record,
  };
}

type Action = 'run' | 'status' | 'resume' | 'decide' | 'cancel';
type ReviewArgs = { action: Action; approval?: string; decision?: 'approve' | 'reject' };

async function advanceReview(
  snapshot: StateSnapshot,
  { action, approval, decision }: ReviewArgs,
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
    const binding = { key: runId, inputDigest: digest(gate.value), manifestDigest };
    const revision = gate.id;
    if (decision) receipts.recordDecision(binding, revision, decision);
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
) {
  const { action } = request;
  const { steps } = descriptor;
  const graph = createCompilerOptGraph(
    compilerOptWorkerOperations(port, blobs, steps, memory ? { memory } : {}),
    saver,
  );
  const config = {
    configurable: { thread_id: runId },
    durability: 'sync' as const,
    recursionLimit: 3 * descriptor.maxIterations + 10,
  };
  let snapshot = await graph.getState(config);
  if (!snapshot.config.configurable?.checkpoint_id && (action === 'run' || action === 'resume')) {
    await port.recordIdentity(descriptor.source);
    const { evalSpec, threshold } = steps;
    await graph.invoke(
      {
        spec: {
          runId,
          source: descriptor.source,
          maxIterations: descriptor.maxIterations,
          evalSpecDigest: evalSpec.digest,
          metric: evalSpec.manifest.metric,
          direction: evalSpec.manifest.direction,
          ...(threshold === undefined ? {} : { routerThreshold: threshold }),
        },
      },
      config,
    );
  } else if (action === 'resume' || action === 'decide') {
    await advanceReview(snapshot, request, saver, config, receipts, runId, manifestDigest, resume =>
      graph.invoke(resume ? new Command({ resume }) : null, config),
    );
  }
  snapshot = await graph.getState(config);
  const gate = snapshot.tasks.flatMap(task => task.interrupts)[0];
  return {
    runId,
    workflow: steps.kind,
    status: gate ? 'waiting_approval' : (snapshot.values.endReason ?? 'pending'),
    ...(gate ? { approval: { id: gate.id, value: gate.value, diagnosis: undefined } } : {}),
    ...(snapshot.next.length === 1 ? { nextStage: snapshot.next[0] } : {}),
    ...(snapshot.values.incumbent ? { winner: snapshot.values.incumbent } : {}),
    ...(snapshot.values.consumed ? { consumed: snapshot.values.consumed } : {}),
  };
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
    process.stdout.write(usage);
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
  readonly runId?: string;
  readonly runners?: RunnerGrants;
}

/** Shared by the trusted local CLI and owner-configured stdio transport. */
export async function executeWorkflowHost(request: WorkflowHostRequest) {
  const { action, policyPath, dataDir, config, approval, decision } = request;
  if ((action === 'run') !== Boolean(config)) throw new Error('Run requires its admitted profile');
  const policy = loadHostPolicy(policyPath);
  const runners = request.runners ?? {};
  if (deploymentOf(policy) !== 'standard')
    throw new Error('Agent requires an explicit standard owner policy');
  validateRunnerCredentials(policy.debugCredentials, runners);
  const bindings = runnerBindings(runners);
  const policyDigest = digest(readFileSync(policyPath, 'utf8'));
  const requestedId = request.runId ?? 'workflow-run';
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(requestedId)) throw new Error('Invalid run identity');
  const initial = config ? readWorkflow(config, runners, policy.memory) : undefined;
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
  if (!readOnly && !lock) throw new Error('Workflow directory has an active owner');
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
      const memory = await freezeMemory(initial.descriptor, policy.memory, blobs);
      const manifest = {
        version,
        workflow: initial.descriptor,
        policyDigest,
        runId: requestedId,
        runners: bindings,
        ...(memory ? { memory } : {}),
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
    };
    if (
      manifest.version !== version ||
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
      const pinned = manifest.memory || workflow.releases;
      if (initial && pinned) receipts.recordArtifact(memoryKey, manifestDigest);
      if (receipts.artifactDescriptor(memoryKey) !== (pinned ? manifestDigest : undefined))
        throw new Error('Workflow memory manifest changed or release pin invalid');
      const memory = restoreMemory(workflow, policy.memory, manifest.memory, blobs, readOnly);
      const memoryStatus = () => ({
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
      if (cancelled) {
        if (action !== 'cancel' && action !== 'status')
          throw new RpcFault('stale_conflict', 'Run is fenced by cancellation');
        return {
          runId,
          workflow: workflow.steps.kind,
          status: cancelled,
          nextStage: undefined,
          approval: undefined,
          executions: evidence.executions,
          ...memoryStatus(),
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
        );
        const result =
          workflow.steps.kind === 'bug-triage'
            ? await triage(
                { ...workflow, steps: workflow.steps },
                port,
                saver,
                receipts,
                runId,
                manifestDigest,
                {
                  action,
                  ...(approval === undefined ? {} : { approval }),
                  ...(decision === undefined ? {} : { decision }),
                },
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
                {
                  action,
                  ...(approval === undefined ? {} : { approval }),
                  ...(decision === undefined ? {} : { decision }),
                },
                memory,
              );
        return {
          ...result,
          ...memoryStatus(),
          executions: (await worker.queryRun(runId)).executions,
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

function executableFingerprint(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export type WorkflowHostStatus = Awaited<ReturnType<typeof executeWorkflowHost>>;

/** Export only artifacts published by the status result, not arbitrary CAS objects. */
export function workflowOutputs(
  status: WorkflowHostStatus,
): { label: string; ref: ArtifactPointer }[] {
  if ('candidate' in status && status.candidate)
    return [{ label: 'Candidate', ref: status.candidate }];
  if (!('winner' in status) || !status.winner) return [];
  const outputs = [
    { label: 'Candidate', ref: status.winner.candidate.ref },
    { label: 'Evaluation report', ref: status.winner.evaluation.ref },
    ...('consumed' in status && status.consumed ? [{ label: 'Result', ref: status.consumed }] : []),
  ];
  return outputs.filter(
    (item, index) => outputs.findIndex(other => other.ref.digest === item.ref.digest) === index,
  );
}
