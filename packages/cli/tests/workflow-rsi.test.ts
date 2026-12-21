import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ArtifactPointer,
  type ArtifactRef,
  computeCanonicalDigest as digest,
} from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import {
  BlobStore,
  createHostCompiler,
  createLocalWorker,
  loadHostPolicy,
  MemoryHost,
  MemoryRun,
  prepareCompilerHoldout,
  ReceiptStore,
  type WorkflowWorker,
} from '@adf/runtime/host';
import { MemorySaver } from '@langchain/langgraph';
import { expect, it } from 'vitest';
import { TemplateAssets } from '../src/templates/assets.js';
import { compilerOptExecution } from '../src/templates/compiler-opt.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';

const identity = ({ id, version, digest: hash }: ArtifactPointer) => digest([id, version, hash]);

function createWorkflow(executable: string, topics: string[]) {
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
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
  writeFileSync(config, JSON.stringify(workflow));
  const options = { policyPath, runners, dataDir: join(root, 'development') };

  return {
    owner,
    topics,
    workflow,
    assets,
    source,
    nodes,
    text,
    revised,
    options,
    config,
    controlsDigest: digest(policy),
  };
}

function controlledWorker(
  fixture: ReturnType<typeof setup>,
  memory: MemoryRun,
  blobs: BlobStore,
  receipts: ReceiptStore,
) {
  const {
    options: { policyPath, runners },
    source,
    nodes,
    revised,
    controlsDigest,
  } = fixture;
  const runtime = createLocalWorker(
    createHostCompiler(blobs, runners, memory),
    loadHostPolicy(policyPath),
    blobs,
    receipts,
    runners,
  );
  const artifacts = new Map<string, ArtifactRef>([[identity(source), source]]);
  const dispatches: string[] = [];
  const worker: WorkflowWorker = {
    async executeStep(step) {
      const input = { ...step, runId: JSON.parse(step.key)[0], manifestDigest: controlsDigest };
      const agent = step.role === 'generate';
      if (agent) {
        expect([digest(nodes.generate), digest(revised)]).toContain(digest(step.node));
        expect(step.inputs.adfMemory?.digest).toBe(memory.manifest.snapshots.generate);
      }
      const result = await runtime.executeStep(
        agent ? { ...input, expectedEnvelopeDigest: runtime.previewEnvelopeDigest(input) } : input,
      );
      dispatches.push(step.role);
      for (const output of Object.values(result.outputs)) artifacts.set(identity(output), output);
      return result;
    },
    async resolveArtifact(pointer) {
      return artifacts.get(identity(pointer))!;
    },
    async resolveIdentity() {
      throw new Error('unexpected read');
    },
    async recordIdentity() {
      throw new Error('unexpected write');
    },
  };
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

  return { input, dispatches };
}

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
    const scope = { workflow: workflow.template, role: 'generate', topics };
    const before = project.exportDevelopment(scope);
    expect(before.documents[0]?.document.implementation?.strategies).toEqual(['trim']);

    for (const asset of assets.blobs.values()) await blobs.putBytes(asset.bytes, asset.digest);
    const request = {
      runId: 'controlled',
      workflow: scope.workflow,
      roles: { generate: nodes.generate },
    };
    const writable = await project.freeze(request, blobs);
    const memory = new MemoryRun(owner, request, writable.manifest, blobs);

    const { input, dispatches } = controlledWorker(fixture, memory, blobs, receipts);
    await expect(prepareCompilerHoldout({ ...input, memory: writable })).rejects.toThrow(
      /writable/,
    );
    expect(dispatches).toEqual([]);
    const comparison = await prepareCompilerHoldout(input);
    const { rsi } = project;
    const target = { workflow: scope.workflow, role: scope.role, node: nodes.generate };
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
      holdouts: [comparison.holdout],
    });
    const pair = await comparison.run(rsi, proposal.id);
    expect(pair.baseline.evaluation.metrics.size).toBe(7);
    expect(pair.proposed.evaluation.metrics.size).toBe(6);
    const count = dispatches.length;
    const replay = await prepareCompilerHoldout(input);
    expect(await replay.run(rsi, proposal.id)).toEqual(pair);
    expect(dispatches).toHaveLength(count);
    expect(project.exportDevelopment(scope)).toEqual(before);
    const review = rsi.review(proposal.id, [pair]);
    expect(review.verdict).toBe('requires_owner_review');
    const release = rsi.publish(review.id, { owner: 'test-owner', reason: 'Fixture acceptance' });
    writeFileSync(
      config,
      JSON.stringify({ ...workflow, generator: { ...workflow.generator, release: release.id } }),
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
      JSON.stringify({ ...workflow, generator: { ...workflow.generator, release: 'stable' } }),
    );
    writeFileSync(
      registry,
      JSON.stringify({
        compile: {
          config,
          policy: options.policyPath,
          runners: options.runners,
          task: { evidence: true, explore: ['state', 'artifact'] },
        },
      }),
    );
    const workspace = new Workspace(join(root, 'workspace'), registry, true);
    const parent = await workspace.write(writer => writer.submit('compile', 'parent'));
    const doneParent = await workspace.write(writer =>
      writer.decide(parent.runId, parent.status.approval!.id!, 'approve', 'approval'),
    );
    expect(doneParent).toMatchObject({ status: 'budget_exhausted' });
    const rollback = rsi.rollback(release.id, { owner: 'test-owner', reason: 'restore original' });
    const fork = (mode: 'state' | 'artifact', key: string) =>
      workspace.write(writer =>
        writer.fork({
          runId: parent.runId,
          round: 1,
          mode,
          idempotencyKey: key,
        }),
      );
    const state = await fork('state', 'state');
    expect(state.status.releases).toEqual({ generate: release.id });
    expect(state.status.memory?.roles).toEqual(parent.status.memory?.roles);
    rsi.revoke(release.id, { owner: 'test-owner', reason: 'withdraw version' });
    await expect(fork('state', 'state-blocked')).rejects.toThrow(/Revoked/);
    const artifact = await fork('artifact', 'artifact');
    expect(artifact.status.releases).toEqual({ generate: rollback.id });
    expect(artifact.status.approval?.value).toMatchObject({ prompt: workflow.generator.prompt });
  } finally {
    receipts.close();
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
