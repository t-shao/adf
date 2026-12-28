import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { hostPython } from '@adf/runtime';
import {
  admittedAgent,
  admittedRunner,
  executableFingerprint,
  type Fingerprints,
  loadHostPolicy,
  MemoryHost,
  type MemoryPolicy,
  parseEvalManifest,
  prepareTaskInputs,
  type ReleaseSelector,
  type RunnerGrants,
  resolveRunnerRole,
  taskArtifact,
  taskNode,
  withGuidance,
} from '@adf/runtime/host';
import { type ForkInput, forkInputs } from './exploration.js';
import {
  inputIdentity,
  type TaskManifest,
  type TaskProfile,
  type TaskRequest,
} from './task-request.js';
import { TemplateAssets } from './templates/assets.js';
import { parseWorkflowTemplate, registeredScope, templateBindings } from './templates/registry.js';
import { type RegisteredSteps, workflowId } from './workflows/registration.js';
import type { WorkflowRegistry } from './workflows/registry.js';

export type { Fingerprints } from '@adf/runtime/host';

export function runnerBindings(runners: RunnerGrants) {
  return bindRunners(runners);
}

export function bindRunners(runners: RunnerGrants, cache?: Fingerprints) {
  return Object.fromEntries(
    Object.entries(runners).map(([id, { executable }]) => {
      const { version } = admittedRunner(id);
      if (!executable || resolve(executable) !== executable)
        throw new Error('Agent requires an absolute path to a regular executable');
      return [id, { version, executable, digest: executableFingerprint(executable, cache) }];
    }),
  );
}

export function toolIdentities(
  nodes: readonly ExecStepNode[],
  additionalTools: readonly string[] = [],
  cache?: Fingerprints,
) {
  const commands = nodes.flatMap(node =>
    typeof node.config.executable === 'string' ? [node.config.executable] : [],
  );
  commands.push(...additionalTools);
  return Object.fromEntries(
    [...new Set(commands)].map(path => {
      if (resolve(path) !== path) throw new Error('Task commands require absolute paths');
      return [path, executableFingerprint(realpathSync(path), cache)];
    }),
  );
}

// Evaluation uses the interpreter from the frozen manifest. Bind the actual
// executable for both admission and comparison, including the default Python.
export function registeredTools(
  steps: RegisteredSteps,
  read: (digest: string) => Uint8Array,
  cache?: Fingerprints,
) {
  const verifiers = Object.fromEntries(
    Object.entries(steps.nodes).flatMap(([role, node]) => {
      if (resolveRunnerRole(node.runner, {}) !== 'evaluator') return [];
      const sha = String(node.config.evalSpecDigest);
      const manifest = parseEvalManifest(Buffer.from(read(sha)), sha);
      return [[role, manifest.toolchain.verifierExecutable ?? hostPython()]];
    }),
  );
  return {
    executables: toolIdentities(Object.values(steps.nodes), Object.values(verifiers), cache),
    ...(Object.keys(verifiers).length && { verifiers }),
  };
}

/** Resume verifies the original execution scope without consulting today's stable versions. */
type Selection = 'scope' | Readonly<Record<string, string>>;

export function readWorkflow(
  file: string,
  sourceText: string,
  runners: RunnerGrants,
  options: {
    owner?: MemoryPolicy | undefined;
    task?: TaskProfile | undefined;
    selection?: Selection | undefined;
    workflows?: WorkflowRegistry | undefined;
    cache?: Fingerprints | undefined;
  } = {},
) {
  const { owner, task, selection, workflows, cache } = options;
  const { raw, maxIterations, template } = parseWorkflowTemplate(sourceText, workflows);
  if (task?.explore?.includes('state') && !template.state)
    throw new Error('This workflow cannot export a selection state');
  const requested = new Map<string, ReleaseSelector>();
  const assets = new TemplateAssets({
    registerRelease(role, selector) {
      if (!owner) throw new Error('RSI release requires an owner project');
      requested.set(role, selector);
    },
    readFile: input => {
      const resolved = resolve(dirname(file), input);
      if (!lstatSync(resolved).isFile()) throw new Error('Template asset must be a regular file');
      return readFileSync(resolved);
    },
  });
  const ports = task?.inputs ?? {};
  const source = Object.values(ports).some(port => port.entry)
    ? assets.entry({ text: '' })
    : assets.entry(raw.input);
  const built = template.build(raw, assets);
  const readAsset = (sha: string) => {
    const asset = assets.blobs.get(sha);
    if (!asset) throw new Error('Expected evaluator manifest in workflow assets');
    return asset.bytes;
  };
  const steps =
    built.kind === 'registered' ? { ...built, ...registeredTools(built, readAsset, cache) } : built;
  const kind = workflowId(steps);
  if (steps.kind === 'registered' && task?.explore)
    throw new Error('Exploration requires a registered round verifier');
  const { roles, bind } = templateBindings(steps);
  const nodes = new Map<string, ExecStepNode>(Object.entries(roles));
  const declared = [
    ...Object.values(ports).flatMap(port => port.roles),
    ...(task?.autonomous ?? []),
    ...(task?.guidance ?? []),
  ];
  if (declared.some(role => !nodes.has(role))) throw new Error('Unknown task role');
  if (task?.autonomous.some(role => !admittedAgent(nodes.get(role)!.runner)))
    throw new Error('Only Agent roles may be preauthorized');
  function extend(role: string) {
    const node = taskNode(nodes.get(role)!, role, ports);
    return task?.guidance?.includes(role) ? withGuidance(node) : node;
  }
  const original = { source, maxIterations, steps: bind(extend) };
  const releases: Record<string, string> = {};
  if (owner && requested.size && selection !== 'scope') {
    const contract = registeredScope(original.steps);
    const requests = [...requested].map(([role, selector]) => {
      const version = selection?.[role];
      if (selection && !version) throw new Error('Missing inherited RSI version');
      return {
        target: {
          workflow: kind,
          role,
          node: nodes.get(role)!,
          ...contract,
        },
        selector: selector === 'stable' && version ? { version } : selector,
      };
    });
    const project = MemoryHost.open(owner);
    try {
      const pins = project.rsi.selectAll(requests);
      for (const [index, pin] of pins.entries()) {
        const role = requests[index]!.target.role;
        nodes.set(role, pin.node);
        releases[role] = pin.releaseId;
        for (const text of pin.texts) assets.text(text);
      }
    } finally {
      project.close();
    }
  }
  const bound = Object.keys(releases).length ? bind(extend) : original.steps;
  for (const node of templateBindings(bound).workers) {
    const role = resolveRunnerRole(node.runner, runners);
    if (
      !role ||
      (role === 'agent' &&
        (!('executable' in node.config) ||
          node.config.executable !== runners[node.runner.id]?.executable))
    )
      throw new Error('Unsupported runner or executable missing from the workflow host grant');
  }
  const pins = Object.keys(releases).length ? { releases } : {};
  return {
    descriptor: { source, maxIterations, steps: bound, ...pins },
    assets,
    roles,
    original,
    usesRelease: requested.size > 0,
    followsStable: [...requested.values()].includes('stable'),
  };
}
export type Descriptor = ReturnType<typeof readWorkflow>['descriptor'];

export interface TaskRegistration {
  readonly workflows?: WorkflowRegistry;
  readonly config: string;
  readonly policyPath: string;
  readonly runners: RunnerGrants;
  readonly task: TaskProfile;
}

/** A grant covers executable identities and the fixed template, never caller-supplied bytes. */
export function taskDefinition(
  profile: TaskRegistration,
  cache?: Fingerprints,
  selection?: Selection,
) {
  const { config, policyPath, runners, task } = profile;
  const { inputs, autonomous, name } = task;
  const policy = loadHostPolicy(policyPath);
  const source = readFileSync(config, 'utf8');
  const { descriptor, assets, original, followsStable, usesRelease } = readWorkflow(
    config,
    source,
    runners,
    { owner: policy.memory, task, selection, workflows: profile.workflows, cache },
  );
  const bindings = bindRunners(runners, cache);
  const { workers: nodes, tools: additionalTools } = templateBindings(descriptor.steps);
  const tools =
    descriptor.steps.kind === 'registered' && descriptor.steps.executables
      ? descriptor.steps.executables
      : toolIdentities(nodes, additionalTools, cache);
  const profileDigest = digest([source, policy.sourceDigest, bindings]);
  const identity = (definition: Descriptor) =>
    digest([
      'adf.task-scope/v1',
      name,
      profileDigest,
      definition,
      tools,
      inputs,
      autonomous,
      ...(task.guidance ? [task.guidance] : []),
      ...(task.evidence ? ['adf.rounds/v1'] : []),
      ...(task.explore ? [task.explore] : []),
    ]);
  const revision = identity(descriptor);
  const scope = descriptor.releases ? identity(original) : revision;
  const description = {
    profile: name,
    workflow: workflowId(descriptor.steps),
    revision: followsStable ? scope : revision,
    ...(descriptor.releases ? { releases: descriptor.releases, resolvedRevision: revision } : {}),
    inputs,
    maxRounds: descriptor.maxIterations,
    autonomous,
    ...(task.guidance ? { guidance: task.guidance } : {}),
    ...(task.evidence ? { evidence: true } : {}),
    ...(task.explore ? { explore: task.explore } : {}),
    tools,
    trustedExecution: nodes.map(node => ({ runner: node.runner, nodeDigest: digest(node) })),
  };
  return {
    descriptor,
    assets,
    description,
    profileDigest,
    revision,
    scope,
    usesRelease,
    followsStable,
  };
}

export function assertAuthority(task: TaskProfile, revision: string) {
  if (task.autonomous.length && task.authorization !== revision)
    throw new RpcFault('stale_conflict', 'Autonomous execution requires an exact owner grant');
}

export function prepareTask(
  profile: TaskRegistration,
  request: TaskRequest | ForkInput,
  expectedProfile: string,
) {
  const inherited =
    'fork' in request && request.fork.mode === 'state'
      ? request.point.workflow.releases
      : undefined;
  const { descriptor, assets, description, profileDigest, revision, scope } = taskDefinition(
    profile,
    undefined,
    inherited,
  );
  if (
    'fork' in request &&
    workflowId(request.point.workflow.steps) !== workflowId(descriptor.steps)
  )
    throw new RpcFault('stale_conflict', 'Workflow changed');
  if (profileDigest !== expectedProfile) throw new RpcFault('stale_conflict');
  const { autonomous } = description;
  assertAuthority(profile.task, description.revision);
  const rounds =
    'fork' in request
      ? (request.fork.budget?.rounds ?? request.point.task.budget.rounds)
      : (request.budget?.rounds ?? descriptor.maxIterations);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > descriptor.maxIterations)
    throw new RpcFault('invalid_params', 'Round budget exceeds the workflow limit');
  function direct(submission: TaskRequest) {
    const { inputs, snapshots } = prepareTaskInputs(profile.task.inputs, submission.inputs);
    for (const bytes of snapshots.values()) assets.add(bytes);
    const entry = inputs.find(input => input.entry);
    return {
      inputs,
      source: entry ? taskArtifact(entry) : descriptor.source,
      metadata: submission.metadata,
      origin: undefined,
    };
  }
  const data =
    'fork' in request ? forkInputs(request, profile.task, revision, assets) : direct(request);
  const { inputs, source, metadata } = data;
  const branch = data.origin ? data : undefined;
  const { steps } = descriptor;
  const { workers, conditions: evaluation } = templateBindings(steps);
  const conditions = digest([
    'adf.analysis/v1',
    workflowId(steps),
    rounds,
    description.tools,
    profile.task.inputs,
    workers.map(node => node.runner),
    evaluation,
  ]);
  const task: TaskManifest = {
    version: 'adf.task/v1',
    profile: profile.task.name,
    revision,
    ...(descriptor.releases ? { authority: { scope, grant: description.revision } } : {}),
    conditions,
    autonomous,
    metadata,
    ...(branch ? { origin: branch.origin } : {}),
    ...(branch?.seed ? { seed: branch.seed } : {}),
    ...(profile.task.explore
      ? {
          explore: {
            modes: profile.task.explore,
            ports: digest(profile.task.inputs),
            maxRounds: descriptor.maxIterations,
          },
        }
      : {}),
    ...(profile.task.guidance ? { guidance: profile.task.guidance } : {}),
    ...(profile.task.labels ? { labels: profile.task.labels } : {}),
    ...(profile.task.evidence ? { evidence: true } : {}),
    budget: { rounds },
    inputs,
    inputDigest: inputIdentity(source.digest, inputs),
  };
  return {
    descriptor: { ...descriptor, source, maxIterations: rounds },
    assets,
    task,
    ...(branch?.guidance ? { suggestion: branch.guidance } : {}),
    ...(branch?.inheritedMemory ? { inheritedMemory: branch.inheritedMemory } : {}),
  };
}
