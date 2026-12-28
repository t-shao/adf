import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import {
  BlobStore,
  createHostCompiler,
  createLocalWorker,
  loadHostPolicy,
  MemoryHost,
  MemoryRun,
  ReceiptStore,
  readDevelopmentTrajectory,
  workflowWorker,
} from '@adf/runtime/host';
import { MemorySaver } from '@langchain/langgraph';
import { expect, it } from 'vitest';
import {
  compilerValidation,
  prepareCompilerHoldout,
} from '../../../examples/compiler-opt/validation.mjs';
import { compilerOptExecution } from '../../../examples/compiler-opt/workflow.mjs';
import { withCliArchive } from '../src/index.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { Workbench } from '../src/web/workbench.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';
import { agyTranscript } from './agy-fixture.js';
import { sampleConfig, sampleScope, sampleSplit, samples, workflows } from './sample-workflows.js';

function createWorkflow(executable: string, topics: string[]) {
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
if [ "$2" = "--json" ]; then
  echo '{"type":"thread.started","thread_id":"dev"}'
  echo '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"synthetic"}}'
  echo '{"type":"turn.completed","usage":{"output_tokens":1}}'
fi
value=$(cat baseline)
case "$value $*" in
  dev*|*"omit trailing newline"*) printf '%s' "$value" > candidate ;;
  *) printf '%s\\n' "$value" > candidate ;;
esac
`,
    { mode: 0o700 },
  );
  const verifier = `import json, pathlib, sys
candidate, tests, expected, result = map(pathlib.Path, sys.argv[1:])
data = candidate.read_bytes()
result.write_text(json.dumps({
    "hardGatePassed": data.strip() == expected.read_bytes(),
    "metrics": {"size": len(data), "adf.strategy.trim": int(data == data.strip())},
    "summary": "private output"
}))`;
  const workflow = {
    template: 'compiler-opt',
    input: { text: 'dev' },
    budget: { maxIterations: 1 },
    generator: { runner: 'codex', executable, prompt: 'Copy the token.', memory: { topics } },
    evalSpec: {
      metric: 'size',
      direction: 'minimize',
      aggregation: 'exact',
      verifierExecutable: hostPython(),
      toolchainVersion: 'fixture',
      compilerArgs: [],
      verifier: { text: verifier },
      testSet: { text: 'single token' },
      referenceOutput: { text: 'dev' },
    },
  };
  return workflow;
}

function setup(root: string) {
  const executable = join(root, 'fixture-runner');
  const config = join(root, 'workflow.yaml');
  const policyPath = join(root, 'policy.json');
  const topics = ['parser'];
  const owner = {
    project: 'test-rsi',
    directory: join(root, 'project'),
    topics,
    strategyMetrics: ['trim'],
    sources: [
      {
        workflow: 'compiler-opt',
        role: 'generate',
        ports: ['candidate', 'report'],
        includeEvaluation: true as const,
      },
    ],
  };
  const runners = { codex: { executable } };
  const workflow = createWorkflow(executable, topics);
  const assets = new TemplateAssets({});
  const source = assets.entry({ text: 'unseen' });
  const nodes = compilerOptExecution(
    {
      ...workflow,
      evalSpec: { ...workflow.evalSpec, referenceOutput: { text: 'unseen' } },
    },
    assets,
  );
  const dev = compilerOptExecution(workflow, new TemplateAssets({}));
  const text = 'Copy the token and omit trailing newline.';
  const revised = {
    ...nodes.generate,
    config: {
      ...nodes.generate.config,
      promptRef: {
        id: 'generate-prompt',
        version: 2,
        kind: 'prompt',
        digest: new TemplateAssets({}).text(text),
      },
    },
  };
  const approved = [
    nodes.prepareBaseline,
    nodes.generate,
    nodes.evaluate,
    nodes.consumeWinner,
    dev.evaluate,
    revised,
  ];
  const policy = {
    memory: owner,
    trustedExecution: approved.map(node => ({ runner: node.runner, nodeDigest: digest(node) })),
    trustedEvaluators: [nodes.evalSpec.manifest.verifierDigest],
    debugCredentials: { codex: { OPENAI_API_KEY: 'synthetic-noncredential' } },
  };
  writeFileSync(policyPath, JSON.stringify(policy));
  writeFileSync(config, JSON.stringify(sampleConfig(workflow)));
  const options = { workflows, policyPath, runners, dataDir: join(root, 'development') };

  return {
    owner,
    topics,
    workflow,
    assets,
    source,
    nodes,
    text,
    policy,
    options,
    config,
    controlsDigest: digest(policy),
  };
}

it('describes only the stable authorization scope before the first release, without initializing Memory', () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-preflight-'));
  try {
    const { owner, options, workflow, config } = setup(root);
    const registry = join(root, 'registry.json');
    const cli = fileURLToPath(new URL('../../../examples/compiler-opt/host.mjs', import.meta.url));
    const describe = (...args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [cli, 'describe', '--registry', registry, '--profile', 'compile', ...args],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      );
    writeFileSync(
      registry,
      JSON.stringify({
        compile: {
          config,
          policy: options.policyPath,
          runners: options.runners,
          task: { autonomous: ['generate'] },
        },
      }),
    );
    expect(() => describe('--scope')).toThrow(/following stable/);
    writeFileSync(
      config,
      JSON.stringify(
        sampleConfig({ ...workflow, generator: { ...workflow.generator, release: 'stable' } }),
      ),
    );
    const scope = describe('--scope');
    expect(scope).toMatchObject({
      profile: 'compile',
      scopeOnly: true,
      autonomous: ['generate'],
      revision: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(scope).not.toHaveProperty('trustedExecution');
    expect(scope).not.toHaveProperty('releases');
    expect(existsSync(join(owner.directory, 'memory.sqlite'))).toBe(false);
    expect(() => describe()).toThrow(/Unknown or inactive/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it('describes a strict compiler study with a capture-free node and the registered original Prompt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-validation-preview-'));
  const { config, options, workflow, text, policy, owner, topics, nodes, source } = setup(root);
  const registry = join(root, 'registry.json');
  const validation = join(root, 'holdout.json');
  const held = {
    ...workflow,
    input: { text: 'unseen' },
    evalSpec: { ...workflow.evalSpec, referenceOutput: { text: 'unseen' } },
  };
  const project = MemoryHost.open(owner);
  try {
    writeFileSync(
      registry,
      JSON.stringify({ compile: { config, policy: options.policyPath, runners: options.runners } }),
    );
    writeFileSync(
      config,
      JSON.stringify(
        sampleConfig({
          ...workflow,
          generator: { ...workflow.generator, trajectory: 'development' },
        }),
      ),
    );
    writeFileSync(validation, JSON.stringify(sampleConfig(held)));
    const development = digest('development');
    const id = await project.observe({
      workflow: workflow.template,
      ...sampleScope(config, options),
      role: 'generate',
      topics,
      partition: 'development',
      runId: 'dev',
      summary: 'Unexpected newline',
      fact: 'Emit only the token.',
      taskDigest: development,
      reportDigest: digest('dev report'),
    });
    const item = (family: string, taskDigest: string) => ({
      family,
      taskDigest,
      sourceDigest: taskDigest,
    });
    const split = {
      development: [item('training', development)],
      selection: [],
      final: [item('sealed', source.digest)],
    };
    const hypothesis = {
      mechanism: 'Avoid the postamble',
      prediction: 'One fewer byte',
      guard: 'Token content unchanged',
      evidence: [id],
      asset: { kind: 'prompt' as const, id: 'generate-prompt' },
    };
    const input = {
      registry,
      profile: 'compile',
      policyPath: options.policyPath,
      revision: digest('validator'),
      holdouts: [{ config: validation, gateId: 'size', minImprovement: 1 }],
      basis: 'observations' as const,
      summary: 'Omit the extra newline',
      change: { kind: 'prompt' as const, text },
      hypothesis,
      split,
    };
    const registered = compilerValidation(input);
    expect(registered.plan).toMatchObject({ split, hypothesis });
    const grants = registered.describe();
    expect(grants.trustedExecution).toContainEqual({
      runner: nodes.generate.runner,
      nodeDigest: digest(nodes.generate),
    });
    expect(policy.trustedExecution).toEqual(expect.arrayContaining(grants.trustedExecution));
    expect(() =>
      compilerValidation({
        ...input,
        split: { ...split, final: [item('sealed', digest('other'))] },
      }).describe(),
    ).toThrow(/roster/);
    expect(() =>
      compilerValidation({
        ...input,
        hypothesis: { ...hypothesis, evidence: [digest('other')] },
      }).describe(),
    ).toThrow(/evidence/);
    expect(existsSync(join(owner.directory, 'validation'))).toBe(false);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function controlledWorker(
  fixture: ReturnType<typeof setup>,
  memory: MemoryRun,
  blobs: BlobStore,
  receipts: ReceiptStore,
) {
  const {
    options: { policyPath, runners },
    source,
    nodes,
    controlsDigest,
  } = fixture;
  const runtime = createLocalWorker(
    createHostCompiler(blobs, runners, memory),
    loadHostPolicy(policyPath),
    blobs,
    receipts,
    runners,
  );
  const worker = workflowWorker(runtime, receipts, blobs, 'controlled', controlsDigest, memory, {
    inputs: [],
    autonomous: ['generate'],
    check() {},
  });
  await worker.recordIdentity(source);
  const input = {
    worker,
    blobs,
    nodes,
    source,
    controlsDigest,
    memory,
    checkpointer: new MemorySaver(),
    gate: {
      gateId: 'size',
      evalSpecDigest: nodes.evalSpec.digest,
      objectiveMetric: 'size',
      direction: 'minimize' as const,
      minImprovement: 1,
    },
  };

  return input;
}

it.each(['codex', 'agy'] as const)(
  '[os-agent] [os-candidate] joins %s ATIF to its exact evaluator receipt for local GEPA',
  async runner => {
    const root = mkdtempSync(join(tmpdir(), 'adf-trajectory-eval-'));
    try {
      const { workflow, config, options } = setup(root);
      const executable = runner === 'codex' ? workflow.generator.executable : join(root, 'agy');
      if (runner === 'agy') {
        writeFileSync(
          executable,
          `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.31"; exit; fi
cat baseline > candidate
${agyTranscript}
`,
          { mode: 0o700 },
        );
      }
      const traced = {
        ...workflow,
        generator: {
          runner,
          executable,
          prompt: workflow.generator.prompt,
          trajectory: 'development',
        },
      };
      const {
        evalSpec,
        threshold: _threshold,
        ...nodes
      } = compilerOptExecution(traced, new TemplateAssets({}));
      const credentials =
        runner === 'codex' ? { OPENAI_API_KEY: 'synthetic' } : { GEMINI_API_KEY: 'synthetic' };
      writeFileSync(config, JSON.stringify(sampleConfig(traced)));
      writeFileSync(
        options.policyPath,
        JSON.stringify({
          allowDevelopmentTrajectories: true,
          debugCredentials: { [runner]: credentials },
          trustedEvaluators: [evalSpec.manifest.verifierDigest],
          trustedExecution: Object.values(nodes).map(node => ({
            runner: node.runner,
            nodeDigest: digest(node),
          })),
        }),
      );
      const owner = { ...options, runners: { [runner]: { executable } }, runId: 'development' };
      const start = await executeWorkflowHost({ ...owner, config, action: 'run' });
      if (!start.approval?.id) throw new Error('Missing approval');
      await executeWorkflowHost({
        ...owner,
        action: 'decide',
        approval: start.approval.id,
        decision: 'approve',
      });
      await withCliArchive(
        owner,
        archive => {
          const attempts = archive.attempts();
          const producer = attempts[1]!.attemptId;
          const evaluator = attempts[2]!.attemptId;
          const python = process.env.ADF_ATIF_PYTHON ?? join(root, 'missing-python');
          expect(() =>
            readDevelopmentTrajectory(archive, producer, {
              python,
              evaluationAttemptId: attempts[3]!.attemptId,
            }),
          ).toThrow();
          const view = readDevelopmentTrajectory(archive, producer, {
            python,
            evaluationAttemptId: evaluator,
          });
          if (!process.env.ADF_ATIF_PYTHON) {
            expect(view.status).toBe('sdk_unavailable');
            return;
          }
          if (view.status !== 'available') throw new Error(view.status);
          expect(view.report).toEqual(archive.attempt(evaluator).output('report'));
          expect(view.report?.evalReport?.generatorEnvelopeDigest).toBe(
            view.evidence.envelopeDigest,
          );
          expect(view.report?.evalReport?.metrics.size).toBe(3);
          expect(view.atif.toString()).not.toContain('private output');
          const gepa = process.env.ADF_GEPA_PYTHON;
          if (gepa) {
            const consumer = fileURLToPath(new URL('./consume_atif.py', import.meta.url));
            const received = execFileSync(gepa, ['-I', '-B', consumer], {
              env: {},
              cwd: root,
              input: Buffer.concat([Buffer.from(`${JSON.stringify(view.report)}\n`), view.atif]),
              encoding: 'utf8',
              timeout: 15000,
              stdio: ['pipe', 'pipe', 'ignore'],
            });
            expect(received.trim()).toBe(createHash('sha256').update(view.atif).digest('hex'));
          }
        },
        samples,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it('[os-agent] [os-candidate] gates a Prompt with real compiler receipts, then independently pins it in a new run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-compiler-rsi-'));

  const fixture = setup(root);
  const { owner, topics, workflow, assets, nodes, text, options, config } = fixture;
  const project = MemoryHost.open(owner);
  const blobs = new BlobStore(join(root, 'holdout'));
  const receipts = new ReceiptStore(join(blobs.dataDir, 'receipts.sqlite'));
  try {
    const initial = await executeWorkflowHost({ ...options, action: 'run', config });
    const done = await executeWorkflowHost({
      ...options,
      action: 'decide',
      approval: initial.approval!.id!,
      decision: 'approve',
    });
    expect(done.memoryActivity?.roles.generate?.feedback).toBe(1);
    const scope = {
      workflow: workflow.template,
      role: 'generate',
      topics,
      ...sampleScope(config, options),
    };
    const before = project.exportDevelopment(scope);
    expect(before.documents[0]?.document.implementation?.strategies).toEqual(['trim']);

    for (const asset of assets.blobs.values()) await blobs.putBytes(asset.bytes, asset.digest);
    const request = {
      runId: 'controlled',
      workflow: scope.workflow,
      ...sampleScope(config, options),
      roles: { generate: nodes.generate },
    };
    const writable = await project.freeze(request, blobs);
    const memory = new MemoryRun(owner, request, writable.manifest, blobs);

    const input = await controlledWorker(fixture, memory, blobs, receipts);
    await expect(prepareCompilerHoldout({ ...input, memory: writable })).rejects.toThrow(
      /writable/,
    );
    const generate = {
      ...nodes.generate,
      config: { ...nodes.generate.config, trajectory: 'development' },
    };
    await expect(
      prepareCompilerHoldout({ ...input, nodes: { ...nodes, generate } }),
    ).rejects.toThrow(/capture is forbidden on holdouts/);
    expect(receipts.taskKeys()).toEqual([]);
    await expect(
      prepareCompilerHoldout({
        ...input,
        developmentNode: {
          ...generate,
          config: { ...generate.config, sandbox: 'changed' },
        },
      }),
    ).rejects.toThrow(/generators differ/);
    const { rsi } = project;
    const target = {
      workflow: scope.workflow,
      role: scope.role,
      node: nodes.generate,
      ...sampleScope(config, options),
    };
    const comparison = await prepareCompilerHoldout({ ...input, target });
    const proposal = rsi.propose({
      target,
      topics,
      basis: {
        strategy: 'trim',
        metric: 'size',
        direction: 'minimize',
        trialThreshold: 4,
        medianThreshold: 3,
        minTrials: 1,
        minTasks: 1,
        minCandidatesPerTask: 1,
      },
      change: { kind: 'prompt', text },
      summary: 'Avoid a redundant byte',
      hypothesis: {
        mechanism: 'Avoid postamble',
        prediction: 'One fewer byte',
        guard: 'Preserve token',
        evidence: [before.documents[0]!.id],
        asset: { kind: 'prompt', id: 'generate-prompt' },
      },
      split: sampleSplit(before.documents[0]!.document.taskDigest!, comparison.holdout.taskDigest),
      original: workflow.generator.prompt,
      holdouts: [comparison.holdout],
    });
    const beforeDispatch = receipts.launches('controlled');
    await expect(comparison.recover(proposal.id, rsi)).rejects.toThrow(/terminal evidence/);
    expect(receipts.launches('controlled')).toEqual(beforeDispatch);
    const pair = await rsi.runTrial(proposal.id, comparison.holdout.taskDigest, () =>
      comparison.run(rsi, proposal.id),
    );
    expect(pair.baseline.evaluation.metrics.size).toBe(7);
    expect(pair.proposed.evaluation.metrics.size).toBe(6);
    for (const arm of [pair.baseline, pair.proposed]) {
      expect(arm.candidate.memoryDigest).toBe(comparison.holdout.memoryDigest);
    }
    const launches = receipts.launches('controlled');
    expect(launches).toContainEqual(expect.objectContaining({ id: 'codex', count: 2 }));
    const replay = await prepareCompilerHoldout({ ...input, target });
    expect(await replay.recover(proposal.id, rsi)).toEqual(pair);
    expect(await replay.run(rsi, proposal.id)).toEqual(pair);
    expect(receipts.launches('controlled')).toEqual(launches);
    expect(project.exportDevelopment(scope)).toEqual(before);
    const review = rsi.review(proposal.id, [pair]);
    expect(review.verdict).toBe('requires_owner_review');
    const release = rsi.publish(review.id, { owner: 'test-owner', reason: 'Fixture acceptance' });
    writeFileSync(
      config,
      JSON.stringify(
        sampleConfig({ ...workflow, generator: { ...workflow.generator, release: release.id } }),
      ),
    );
    const released = await executeWorkflowHost({
      ...options,
      action: 'run',
      dataDir: join(root, 'next'),
      config,
    });
    expect(released.releases?.generate).toBe(release.id);
    expect(released.approval?.value).toMatchObject({ prompt: text });
    expect(project.exportDevelopment(scope)).toEqual(before);
    const registry = join(root, 'registry.json');
    writeFileSync(
      config,
      JSON.stringify(
        sampleConfig({ ...workflow, generator: { ...workflow.generator, release: 'stable' } }),
      ),
    );
    writeFileSync(
      registry,
      JSON.stringify({
        compile: {
          config,
          policy: options.policyPath,
          runners: options.runners,
          task: { evidence: true, explore: ['artifact'] },
        },
      }),
    );
    const workspace = new Workspace(join(root, 'workspace'), registry, true, workflows);
    const parent = await workspace.write(writer => writer.submit('compile', 'parent'));
    const doneParent = await workspace.write(writer =>
      writer.decide(parent.runId, parent.status.approval!.id!, 'approve', 'approval'),
    );
    expect(doneParent).toMatchObject({ status: 'verified' });
    const rollback = rsi.rollback(release.id, { owner: 'test-owner', reason: 'restore original' });
    const fork = (mode: 'artifact', key: string) =>
      workspace.write(writer =>
        writer.fork({
          runId: parent.runId,
          round: 1,
          mode,
          idempotencyKey: key,
        }),
      );
    rsi.revoke(release.id, { owner: 'test-owner', reason: 'withdraw version' });

    const artifact = await fork('artifact', 'artifact');
    expect(artifact.status.releases).toEqual({ generate: rollback.id });
    expect(artifact.status.approval?.value).toMatchObject({ prompt: workflow.generator.prompt });
  } finally {
    receipts.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);

async function replayCompilerPlan(capture: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'adf-validation-'));
  const { config, options, workflow, text, policy, owner, topics, source } = setup(root);
  const registry = join(root, 'registry.json');
  const validation = join(root, 'holdout.json');
  const held = {
    ...workflow,
    input: { text: 'unseen' },
    evalSpec: { ...workflow.evalSpec, referenceOutput: { text: 'unseen' } },
  };
  const authority = join(root, 'holdout-policy.json');
  const project = MemoryHost.open(owner);
  try {
    writeFileSync(
      registry,
      JSON.stringify({ compile: { config, policy: options.policyPath, runners: options.runners } }),
    );
    if (capture) {
      const traced = {
        ...workflow,
        generator: { ...workflow.generator, trajectory: 'development' },
      };
      const { generate } = compilerOptExecution(traced, new TemplateAssets({}));
      writeFileSync(config, JSON.stringify(sampleConfig(traced)));
      writeFileSync(
        options.policyPath,
        JSON.stringify({
          ...policy,
          allowDevelopmentTrajectories: true,
          trustedExecution: [
            ...policy.trustedExecution,
            { runner: generate.runner, nodeDigest: digest(generate) },
          ],
        }),
      );
    }
    writeFileSync(authority, JSON.stringify({ ...policy, trustedExecution: [] }));
    writeFileSync(validation, JSON.stringify(sampleConfig(held)));
    const workspace = new Workspace(join(root, 'workspace'), registry, true, workflows);
    const parent = await workspace.write(writer => writer.submit('compile', 'develop'));
    await workspace.write(writer =>
      writer.decide(parent.runId, parent.status.approval!.id!, 'approve', 'review'),
    );
    const scope = {
      workflow: workflow.template,
      role: 'generate',
      topics,
      ...sampleScope(config, options),
    };
    const before = project.exportDevelopment(scope);
    expect(before.documents).toHaveLength(1);
    const document = before.documents[0]!;
    const task = document.document.taskDigest!;
    const register = () =>
      compilerValidation({
        hypothesis: {
          asset: { kind: 'prompt' as const, id: 'generate-prompt' },
          mechanism: 'Drop the trailing newline',
          prediction: 'Save a byte',
          guard: 'Preserve the token',
          evidence: [document.id],
        },
        split: {
          development: [
            {
              family: 'training',
              taskDigest: task,
              sourceDigest: new TemplateAssets({}).entry(workflow.input).digest,
            },
          ],
          selection: [],
          final: [{ family: 'sealed', taskDigest: source.digest, sourceDigest: source.digest }],
        },
        registry,
        profile: 'compile',
        policyPath: authority,
        revision: digest('validate'),
        holdouts: [{ config: validation, gateId: 'size', minImprovement: 1 }],
        basis: 'observations',
        summary: 'Omit the extra newline',
        change: { kind: 'prompt', text },
      });
    const grants = register().describe();
    expect(policy.trustedExecution).toEqual(expect.arrayContaining(grants.trustedExecution));
    expect(grants.trustedEvaluators).toEqual(policy.trustedEvaluators);
    writeFileSync(authority, JSON.stringify({ ...policy, ...grants }));
    const { plan } = register();
    const app = new Workbench(
      workspace,
      {
        run: false,
        resume: false,
        decide: false,
        cancel: false,
        memory: true,
        rsi: true,
        validate: true,
      },
      undefined,
      [plan],
    );
    const page = async () => {
      const data = await app.learning({});
      if (!('scope' in data) || !data.releases) throw new Error('Missing validation scope');
      return { scope: data.scope.id, ...data.releases };
    };
    const current = await page();
    const candidate = current.candidates[0]!;
    if (!('id' in candidate)) throw new Error('Missing plan');
    const request = { scope: current.scope, id: candidate.id };
    writeFileSync(
      validation,
      JSON.stringify(
        sampleConfig({ ...held, generator: { ...held.generator, release: 'stable' } }),
      ),
    );
    expect(register).toThrow(/release/);
    writeFileSync(
      validation,
      JSON.stringify(sampleConfig({ ...held, input: { text: 'different' } })),
    );
    await expect(app.validate(request)).rejects.toThrow(/changed/);
    expect((await page()).proposals).toEqual([]);
    writeFileSync(validation, JSON.stringify(sampleConfig(held)));
    // Simulate losing the host after both arms have finished but before recording the review.
    const interrupted = new Workbench(workspace, app.grants, undefined, [
      {
        ...plan,
        async prepare(input) {
          const prepared = await plan.prepare(input);
          const trial = prepared.trials[0]!;
          return {
            ...prepared,
            trials: [
              {
                holdout: trial.holdout,
                async run(reader, id) {
                  await trial.run(reader, id);
                  throw new Error('Lost before review');
                },
              },
            ],
          };
        },
      },
    ]);
    await expect(interrupted.validate(request)).rejects.toThrow(/Lost before review/);
    expect((await page()).candidates).toMatchObject([{ resume: true }]);
    function launches() {
      const receipts = new ReceiptStore(
        join(owner.directory, 'validation', request.id, 'receipts.sqlite'),
        true,
      );
      try {
        return receipts.launches(request.id);
      } finally {
        receipts.close();
      }
    }
    const executed = launches();
    expect(executed).toContainEqual(expect.objectContaining({ id: 'codex', count: 2 }));
    await app.validate(request);
    await app.validate(request);
    expect(launches()).toEqual(executed);
    const result = await page();
    expect(result.versions).toEqual([]);
    expect(result.proposals).toHaveLength(1);
    const proposal = result.proposals[0]!;
    expect(proposal.review).toMatchObject({ accepted: true, joint: false });
    const details = await app.change({ scope: current.scope, id: proposal.id });
    expect(details.impact?.changes?.meanGain).toBeCloseTo(1 / 7);
    expect(details.impact).toEqual(proposal.review?.impact);
    expect(JSON.stringify([details, result])).not.toContain('unseen');
    expect(project.exportDevelopment(scope)).toEqual(before);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it(
  '[os-agent] [os-candidate] runs the registered compiler plan under separate owner grants and replays its review',
  () => replayCompilerPlan(false),
  45000,
);

it(
  '[os-agent] [os-candidate] recovers a strict compiler trial with development-only capture without another launch',
  () => replayCompilerPlan(true),
  45000,
);
