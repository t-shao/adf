import { computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import {
  approvedMemory,
  deploymentOf,
  evaluationNode,
  type Holdout,
  loadHostPolicy,
  MemoryHost,
  prepareCompilerHoldout,
  validateRunnerCredentials,
} from '@adf/runtime/host';
import { templateBindings } from '../templates/registry.js';
import { type Fingerprints, readWorkflow, taskDefinition } from '../workflow-definition.js';
import { ownerProfiles, profileFiles } from '../workspace.js';
import { prepareLocalTrials } from './local.js';
import { candidateRequest, type ValidationPlan } from './validation.js';

export interface CompilerValidation
  extends Pick<
    ValidationPlan,
    'profile' | 'revision' | 'basis' | 'change' | 'summary' | 'hypothesis' | 'split'
  > {
  readonly registry: string;
  /** Separately approved validation policy, bound to the same Memory project. */
  readonly policyPath: string;
  readonly holdouts: readonly (Pick<Holdout['gate'], 'gateId' | 'minImprovement' | 'limits'> & {
    config: string;
  })[];
}

/** Read pinned templates without consulting or changing the current RSI head. */
function bind(input: CompilerValidation, cache: Fingerprints) {
  const profile = ownerProfiles(input.registry).get(input.profile);
  const policy = loadHostPolicy(input.policyPath);
  const owner = policy.memory;
  if (
    !profile ||
    !owner ||
    deploymentOf(policy) !== 'standard' ||
    !input.holdouts.length ||
    digest(loadHostPolicy(profile.policyPath).memory ?? null) !== digest(owner)
  )
    throw new Error('Expected an owner-bound compiler validation');
  const { runners } = profile;
  validateRunnerCredentials(policy.debugCredentials, runners);
  const registered = readWorkflow(profile.config, profileFiles(profile).source, runners, {
    owner,
    task: profile.task,
    selection: 'scope',
  });
  if (!('generate' in registered.roles) || !registered.roles.generate.config.memory)
    throw new Error('Expected a registered compiler generator with Memory');
  const node = registered.roles.generate;
  const tasks = input.holdouts.map(({ config, ...requirements }) => {
    const definition = taskDefinition(
      {
        config,
        policyPath: input.policyPath,
        runners,
        task: { name: input.profile, inputs: {}, autonomous: [] },
      },
      cache,
      'scope',
    );
    const { source, steps: nodes, maxIterations } = definition.descriptor;
    if (
      definition.usesRelease ||
      nodes.kind !== 'compiler-opt' ||
      maxIterations !== 1 ||
      nodes.threshold !== undefined ||
      !nodes.generate.config.memory
    )
      throw new Error(
        'Expected a single-round compiler holdout with Memory, no release selector or routing threshold',
      );
    const { metric: objectiveMetric, direction } = nodes.evalSpec.manifest;
    const gate = {
      ...requirements,
      objectiveMetric,
      direction,
      evalSpecDigest: nodes.evalSpec.digest,
    };
    return { source, nodes, gate, assets: definition.assets, revision: definition.revision };
  });
  if (
    tasks.some(task => digest(task.nodes.generate) !== digest(evaluationNode(node))) ||
    new Set(tasks.map(task => task.source.digest)).size !== tasks.length
  )
    throw new Error('Holdouts require one generator and distinct inputs');
  const target = { workflow: 'compiler-opt', role: 'generate', node };
  const revision = digest([
    'adf.compiler-validation/v1',
    input.revision,
    policy.sourceDigest,
    tasks.map(task => [task.revision, task.gate]),
  ]);
  return { owner, runners, policy, target, tasks, revision, registeredAssets: registered.assets };
}

/** A trusted local adapter. The owner reviews the resulting grants separately.
 * No task inputs, execution paths or approvals are taken from an HTTP request. */
export function compilerValidation(options: CompilerValidation) {
  const input = normalizeJsonValue(options);
  if (!/^[a-f0-9]{64}$/.test(input.revision))
    throw new Error('Expected a validation code revision');
  const cache: Fingerprints = new Map();
  const { owner, runners, policy, target, tasks, revision, registeredAssets } = bind(input, cache);
  const { basis, summary, change, profile } = input;
  const cases = tasks.map(({ source, gate }) => ({ taskDigest: source.digest, gate }));
  const topics = approvedMemory(target.node, owner, target.workflow, target.role).topics;
  const request = candidateRequest(input, target, topics, registeredAssets);
  function describe() {
    const view = MemoryHost.view(owner);
    try {
      const preview = view.rsi.preview(request, cases);
      if (!preview.eligible) throw new Error(`Validation is not eligible: ${preview.reason}`);
      const grants = tasks.flatMap(({ nodes }) =>
        templateBindings(nodes)
          .workers.filter(node => node !== nodes.generate)
          .map(node => ({ runner: node.runner, nodeDigest: digest(node) })),
      );
      for (const nodeDigest of Object.values(preview.variants))
        grants.push({ runner: target.node.runner, nodeDigest });
      return {
        trustedExecution: [...new Map(grants.map(grant => [grant.nodeDigest, grant])).values()],
        trustedEvaluators: [
          ...new Set(tasks.map(task => task.nodes.evalSpec.manifest.verifierDigest)),
        ],
      };
    } finally {
      view.close();
    }
  }

  const plan: ValidationPlan = {
    profile,
    role: target.role,
    basis,
    summary,
    change,
    ...(input.hypothesis && { hypothesis: input.hypothesis }),
    ...(input.split && { split: input.split }),
    revision,
    cases,
    async prepare({ planId, check, target: expected }) {
      function verify() {
        check();
        if (digest(expected) !== digest(target) || bind(input, cache).revision !== revision)
          throw new Error('Compiler validation inputs or tools changed');
      }
      const controls = {
        planId,
        revision,
        policy,
        runners,
        workflow: target.workflow,
        roles: { generate: evaluationNode(target.node) },
        autonomous: ['generate'],
        check: verify,
      };
      return prepareLocalTrials(controls, async session => {
        const { worker, blobs, memory, checkpointer, manifestDigest } = session();
        for (const { assets } of tasks) {
          for (const asset of assets.blobs.values())
            await blobs.putBytes(asset.bytes, asset.digest);
        }
        const trials = [];
        for (const { source, nodes, gate } of tasks) {
          await worker.recordIdentity(source);
          trials.push(
            await prepareCompilerHoldout({
              developmentNode: target.node,
              source,
              nodes,
              gate,
              controlsDigest: manifestDigest,
              worker,
              blobs,
              checkpointer,
              memory,
            }),
          );
        }
        return trials;
      });
    },
  };
  return { plan, describe };
}
