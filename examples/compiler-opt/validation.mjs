import { createHash } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { canonicalJson, computeCanonicalDigest as digest, normalizeJsonValue } from '../../packages/kernel/dist/index.js';
import { checkSplit } from '../../packages/runtime/dist/host/index.js';
import { approvedMemory, deploymentOf, evaluationNode, loadHostPolicy, MemoryHost, validateRunnerCredentials, originalAsset, deploymentRecord } from '../../packages/runtime/dist/host/index.js';
import { isEvalGateSpec } from '../../packages/experiment/dist/index.js';
import { inputIdentity, candidateRequest, ownerProfiles, prepareLocalTrials, profileFiles, readWorkflow, registeredScope, taskDefinition, WorkflowRegistry } from '../../packages/cli/dist/index.js';
import { compilerOptWorkflow } from './workflow.mjs';
import { compilerOptWorkerOperations } from './operations.mjs';
import { createCompilerPromptCohort, readCompilerPromptReport } from './prompt-pair.mjs';
export { createCompilerPromptPair } from './prompt-pair.mjs';

const workflows = new WorkflowRegistry([compilerOptWorkflow]);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Read pinned templates without consulting or changing the current RSI head. */
function bind(input, cache) {
    const profile = ownerProfiles(input.registry).get(input.profile);
    const policy = loadHostPolicy(input.policyPath);
    const owner = policy.memory;
    if (!profile ||
        !owner ||
        deploymentOf(policy) !== 'standard' ||
        !input.holdouts.length ||
        digest(loadHostPolicy(profile.policyPath).memory ?? null) !== digest(owner))
        throw new Error('Expected an owner-bound compiler validation');
    const { runners } = profile;
    validateRunnerCredentials(policy.debugCredentials, runners);
    const registered = readWorkflow(profile.config, profileFiles(profile).source, runners, {
        owner,
        task: profile.task,
        selection: 'scope', workflows,
    });
    if (!('generate' in registered.roles) || !registered.roles.generate.config.memory)
        throw new Error('Expected a registered compiler generator with Memory');
    const node = registered.roles.generate;
    const tasks = input.holdouts.map(({ config, family, ...requirements }) => {
        const definition = taskDefinition({
            config,
            policyPath: input.policyPath, workflows,
            runners,
            task: { name: input.profile, inputs: {}, autonomous: [] },
        }, cache, 'scope');
        const { source, steps, maxIterations } = definition.descriptor;
        const { prepare, generate, evaluate, consume } = steps.nodes;
        const nodes = { prepareBaseline: prepare, generate, evaluate, consumeWinner: consume };
        if (definition.usesRelease ||
            steps.id !== compilerOptWorkflow.id ||
            maxIterations !== 1 ||
            steps.objective?.target !== undefined ||
            !nodes.generate.config.memory)
            throw new Error('Expected a single-round compiler holdout with Memory, no release selector or routing threshold');
        const { metric: objectiveMetric, direction } = steps.objective;
        const gate = {
            ...requirements,
            objectiveMetric,
            direction,
            evalSpecDigest: evaluate.config.evalSpecDigest,
        };
        return { source, family, nodes, gate, verifierDigest: definition.assets.input(steps.parameters.evalSpec.verifier, 'evalSpec.verifier'), assets: definition.assets, revision: definition.revision };
    });
    if (tasks.some(task => digest(task.nodes.generate) !== digest(evaluationNode(node))) ||
        new Set(tasks.map(task => task.source.digest)).size !== tasks.length)
        throw new Error('Holdouts require one generator and distinct inputs');
    if (registered.original.steps.id !== compilerOptWorkflow.id) throw new Error('Expected a compiler profile');
    const target = { workflow: compilerOptWorkflow.id, role: 'generate', node, ...registeredScope(registered.original.steps) };
    const revision = digest([
        'adf.compiler-validation/v1',
        input.revision, input.hypothesis ?? null, input.split ?? null, target,
        policy.sourceDigest,
        tasks.map(task => [task.revision, task.gate]),
    ]);
    return { owner, runners, policy, target, tasks, revision, registeredAssets: registered.assets };
}
/** A trusted local adapter. The owner reviews the resulting grants separately.
 * No task inputs, execution paths or approvals are taken from an HTTP request. */
export function compilerValidation(options) {
    const input = normalizeJsonValue(options);
    if (!input.hypothesis || !input.split) throw new Error('Expected a frozen hypothesis and study split');
    if (!/^[a-f0-9]{64}$/.test(input.revision))
        throw new Error('Expected a validation code revision');
    const cache = new Map();
    const { owner, runners, policy, target, tasks, revision, registeredAssets } = bind(input, cache);
    const { basis, summary, change, profile } = input;
    const cases = tasks.map(({ source, gate }) => ({ taskDigest: source.digest, gate }));
    const topics = approvedMemory(target.node, owner, target.workflow, target.role).topics;
    const request = candidateRequest(input, target, topics, registeredAssets);
    function describe() {
        const view = MemoryHost.view(owner);
        try {
            const preview = view.rsi.preview(request, cases);
            if (!preview.eligible)
                throw new Error(`Validation is not eligible: ${preview.reason}`);
            const grants = tasks.flatMap(({ nodes }) => Object.values(nodes).filter(node => node !== nodes.generate)
                .map(node => ({ runner: node.runner, nodeDigest: digest(node) })));
            for (const nodeDigest of Object.values(preview.variants))
                grants.push({ runner: target.node.runner, nodeDigest });
            return {
                trustedExecution: [...new Map(grants.map(grant => [grant.nodeDigest, grant])).values()],
                trustedEvaluators: [
                    ...new Set(tasks.map(task => task.verifierDigest)),
                ],
            };
        }
        finally {
            view.close();
        }
    }
    const plan = {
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
                workflow: target.workflow, contractDigest: target.contractDigest,
                roles: { generate: evaluationNode(target.node) },
                autonomous: ['generate'],
                check: verify,
            };
            return prepareLocalTrials(controls, async (session) => {
                const { worker, blobs, memory, checkpointer, manifestDigest } = session();
                for (const { assets } of tasks) {
                    for (const asset of assets.blobs.values())
                        await blobs.putBytes(asset.bytes, asset.digest);
                }
                const trials = [];
                for (const { source, nodes, gate } of tasks) {
                    await worker.recordIdentity(source);
                    trials.push(await prepareCompilerHoldout({
                        developmentNode: target.node, target,
                        source,
                        nodes,
                        gate,
                        controlsDigest: manifestDigest,
                        worker,
                        blobs,
                        checkpointer,
                        memory,
                    }));
                }
                return trials;
            });
        },
    };
    return { plan, describe };
}
/** Freeze one post-prepare checkpoint. Reuse the existing compiler graph and trusted worker
 * for the two arms, including recovery, evidence verification and read-only memory. */
export async function prepareCompilerHoldout(input) {
  const { worker, blobs, checkpointer, memory, controlsDigest } = input;
  if (worker.archive?.deployment === 'unisolated' || deploymentRecord(blobs.dataDir) !== undefined)
    throw new Error('Compiler holdouts require a standard deployment');
  const { prepareBaseline, generate, evaluate, consumeWinner } = input.nodes;
  const nodes = normalizeJsonValue({ prepareBaseline, generate, evaluate, consumeWinner });
  const { gate, source } = normalizeJsonValue({ gate: input.gate, source: input.source });
  if (nodes.generate.config.trajectory !== undefined)
    throw new Error('Development trajectory capture is forbidden on holdouts');
  if (
    !isDigest(controlsDigest) ||
    !isDigest(source.digest) ||
    !isEvalGateSpec(gate) ||
    (nodes.generate.config.memory !== undefined) !== !!memory ||
    (memory && !memory.readOnly)
  )
    throw new Error('Invalid compiler holdout controls or writable memory');
  const development = normalizeJsonValue(input.developmentNode ?? generate);
  if (digest(evaluationNode(development)) !== digest(nodes.generate))
    throw new Error('Compiler development and validation generators differ');
  const options = memory ? { memory } : {};
  const operations = compilerOptWorkerOperations(worker, blobs, nodes, options);
  const memoryDigest = operations.memory?.digest;
  const identity = digest([
    'adf.compiler-holdout/v1',
    controlsDigest,
    nodes,
    source,
    gate,
    memoryDigest ?? null,
  ]);
  const cohort = createCompilerPromptCohort(
    identity,
    {
      source,
      metric: gate.objectiveMetric,
      direction: gate.direction,
      evalSpecDigest: gate.evalSpecDigest,
    },
    checkpointer,
    operations.prepare,
    memoryDigest,
  );
  const sourceCheckpoint = await cohort.prepareSource();
  const holdout = {
    taskDigest: source.digest,
    sourceCheckpoint,
    controlsDigest: identity,
    gate,
    evaluator: nodes.evaluate.runner,
    ...(memoryDigest ? { memoryDigest } : {}),
  };

  async function pair(rsi, proposalId, mode) {
    const target = input.target ?? { workflow: compilerOptWorkflow.id, role: 'generate', node: development };
    if (digest(target.node) !== digest(development)) throw new Error('Unexpected compiler target');
    const variants = rsi.variants(target, proposalId);
    const test = variants.tests.find(
      item =>
        item.sourceCheckpoint === sourceCheckpoint &&
        item.plan.controlsDigest === digest([identity, item.proposal]),
    );
    if (
      !test ||
      test.taskDigest !== source.digest ||
      test.plan.memoryDigest !== memoryDigest ||
      digest(test.plan.gate) !== digest(gate) ||
      digest(test.plan.evaluator) !== digest(nodes.evaluate.runner)
    )
      throw new Error('Unplanned compiler holdout');
    const { experimentDigest, plan } = test;
    async function measure(side) {
      const revision = variants[side];
      const variantDigest = digest(revision.node);
      if (variantDigest !== plan.variants[side]) throw new Error('RSI variant mismatch');
      const key = digest([experimentDigest, side]);
      if (mode === 'execute') {
        for (const text of revision.texts) await blobs.putBytes(Buffer.from(text));
      }
      // A lost acknowledgement permits a terminal read, never a resume or new dispatch.
      const arm =
        mode === 'recover'
          ? await cohort.readArm(key, sourceCheckpoint)
          : await cohort.runArm(key, sourceCheckpoint, () =>
              compilerOptWorkerOperations(
                worker,
                blobs,
                { ...nodes, generate: revision.node },
                options,
              ),
            );
      const report = await readCompilerPromptReport(arm, gate.evalSpecDigest, ref =>
        worker.resolveArtifact(ref),
      );
      return {
        candidate: arm.candidate,
        evaluation: arm.evaluation,
        report,
        sourceCheckpoint,
        experimentDigest,
        variantDigest,
      };
    }
    return { baseline: await measure('baseline'), proposed: await measure('proposed') };
  }

  return {
    holdout: structuredClone(holdout),
    run: (readerSource, id) => pair(readerSource, id, 'execute'),
    recover: (id, readerSource) => pair(readerSource, id, 'recover'),
  };
}

/** The sample owner fixes the final cases and the claim before granting execution. */
export function sampleSplit(developmentInputs, tasks) {
  const development = new Map();
  for (const { text, family } of developmentInputs) {
    if (typeof text !== 'string' || !family) throw new Error('Expected development text and workload family');
    const sourceDigest = createHash('sha256').update(text).digest('hex');
    const taskDigest = inputIdentity(sourceDigest, [{ name: 'source', sha256: sourceDigest }]);
    if (development.has(taskDigest) && development.get(taskDigest).family !== family)
      throw new Error('Conflicting development workload families');
    development.set(taskDigest, { sourceDigest, taskDigest, family });
  }
  const split = {
    development: [...development.values()],
    selection: [],
    final: tasks.map(({ source, family }) => ({
      sourceDigest: source.digest, taskDigest: source.digest, family,
    })),
  };
  checkSplit(split, []);
  return split;
}

function existingStudy(path, study) {
  let saved;
  try {
    saved = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (canonicalJson(JSON.parse(saved)) !== canonicalJson(study))
    throw new Error(`Conflicting compiler study: ${path}`);
  return true;
}

export function registerStudy(path, study, rsi) {
  const exists = existingStudy(path, study);
  rsi.registerSplit(study.split);
  if (exists) return;
  // Publish only a complete file, without overwriting a concurrent registration.
  const directory = mkdtempSync(join(dirname(path), '.study-'));
  try {
    const pending = join(directory, 'study.json');
    writeFileSync(pending, canonicalJson(study), { flag: 'wx', mode: 0o600 });
    try {
      linkSync(pending, path);
    } catch (error) {
      if (error.code !== 'EEXIST' || !existingStudy(path, study)) throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function sampleValidation(options, describe) {
  const path = join(dirname(options.registry), `study-${options.profile}.json`);
  const { target, owner, tasks } = bind(options, new Map());
  const split = sampleSplit(options.developmentInputs, tasks);
  if (!describe) {
    const study = JSON.parse(readFileSync(path, 'utf8'));
    if (canonicalJson(study.split) !== canonicalJson(split))
      throw new Error(`Conflicting compiler study: ${path}`);
    return compilerValidation({ ...options, split, hypothesis: study.hypothesis });
  }
  const topics = approvedMemory(target.node, owner, target.workflow, target.role).topics;
  const project = MemoryHost.open(owner);
  try {
    const rows = project.rsi.developmentHistory({
      workflow: target.workflow, role: target.role, contractDigest: target.contractDigest, topics,
    }, 100);
    if (!rows.length) throw new Error('Run development tasks before preparing validation');
    checkSplit(split, rows.map(row => row.document.taskDigest));
    const { change, summary } = options;
    const hypothesis = {
      asset: { kind: change.kind, id: change.kind === 'prompt' ? originalAsset(target.node, change).id : change.id },
      evidence: rows.filter(row => options.basis === 'observations' ||
        row.document.implementation?.strategies.includes(options.basis.strategy)).slice(0, 20).map(row => row.id),
      mechanism: summary,
      prediction: '在每个留出输入上达到预设的最小改善幅度。',
      guard: '两组候选均须通过固定验证器的正确性检查。',
    };
    const study = { split, hypothesis };
    const validation = compilerValidation({ ...options, ...study });
    validation.describe();
    registerStudy(path, study, project.rsi);
    return validation;
  } finally {
    project.close();
  }
}
