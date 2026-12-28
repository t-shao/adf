import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import {
  loadHostPolicy,
  MemoryHost,
  type ProjectMemory,
  type Revision,
  RoundReader,
} from '@adf/runtime/host';
import { expect, it } from 'vitest';
import {
  bugTriageExecutionNodes,
  bugTriageWorkflow,
} from '../../../examples/bug-triage/workflow.mjs';
import { type LocalTrial, prepareLocalTrials } from '../src/improvement/local.js';
import type { PreparedTrial, ValidationPlan } from '../src/improvement/validation.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { Workbench } from '../src/web/workbench.js';
import { readWorkflow } from '../src/workflow-definition.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { executeRegistered } from '../src/workflows/execution.js';
import type { RegisteredSteps } from '../src/workflows/registration.js';
import { Workspace } from '../src/workspace.js';
import { fixture, topics } from './memory-fixture.js';
import { sampleConfig, sampleSplit, workflows } from './sample-workflows.js';

function setup(root: string) {
  const data = fixture(root, {
    executable: hostPython(),
    args: [
      '-I',
      '-c',
      `import pathlib,sys
try:
    token=pathlib.Path(sys.argv[1]).read_text()
    valid=token.isalpha()
except Exception:
    sys.exit(2)
sys.exit(0 if valid else 1)`,
      '{{input.candidate}}',
    ],
  });
  writeFileSync(
    data.options.runners.codex.executable,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
if test -f diagnosis; then
  case "$*" in
    *"Trim surrounding spaces"*) read -r token < reproduction; printf '%s' "$token" > candidate ;;
    *) cat reproduction > candidate ;;
  esac
else
  printf 'The token includes extra whitespace.' > diagnosis
fi
`,
  );
  const registry = join(root, 'registry.json');
  const { options, config, workflow } = data;
  writeFileSync(config, JSON.stringify(sampleConfig({ ...workflow, input: { text: ' dev \n' } })));
  writeFileSync(
    registry,
    JSON.stringify({ repair: { config, policy: options.policyPath, runners: options.runners } }),
  );
  const workspace = new Workspace(join(root, 'state'), registry, true, workflows);
  return { ...data, workspace };
}

async function development(workspace: Workspace) {
  const run = await workspace.write(writer => writer.submit('repair', 'development'));
  const { owner } = workspace.binding(run.runId);
  let status = run.status;
  for (const role of ['diagnose', 'review', 'fix']) {
    const { approval } = status;
    if (!approval?.id) throw new Error('Missing owner review');
    if (role === 'review') expect(approval.artifact).toBeDefined();
    else expect(approval.value).toMatchObject({ step: role });
    status = await executeWorkflowHost({
      ...owner,
      action: 'decide',
      approval: approval.id,
      decision: 'approve',
    });
  }
  expect(status.status).toBe('rejected');
}

async function measure(
  run: LocalTrial,
  definition: { source: ArtifactRef; maxIterations: number; steps: RegisteredSteps },
  origin: { diagnosis: ArtifactRef; reproduction: ArtifactRef },
  revision: Revision,
) {
  const { blobs, receipts, worker, runId } = run;
  for (const text of revision.texts) await blobs.putBytes(Buffer.from(text));
  const nodes = { ...definition.steps.nodes, fix: revision.node };
  const steps = { ...definition.steps, nodes };
  const input = {
    runId,
    source: definition.source,
    maxIterations: definition.maxIterations,
    parameters: steps.parameters,
  };
  const execute = (action: Parameters<typeof executeRegistered>[4]) =>
    executeRegistered(bugTriageWorkflow, steps, input, run, action, false);
  const pending = await execute({ action: 'run' });
  const { diagnosis, reproduction } = pending.snapshot.values;
  expect(diagnosis.digest).toBe(origin.diagnosis.digest);
  expect(reproduction.digest).toBe(origin.reproduction.digest);
  expect(await execute({ action: 'resume' }).then(result => result.result.approval)).toEqual(
    pending.result.approval,
  );
  expect(pending.snapshot.next).toEqual(['review']);
  expect(
    worker.archive!.attempts().map(attempt => worker.archive!.context(attempt.attemptId)?.role),
  ).toEqual(['reproduce', 'diagnose']);
  const analysis = pending.result.approval!.artifact!;
  expect(blobs.read(analysis.digest, 1024).toString()).toBe('The token includes extra whitespace.');
  if (!pending.gate?.id) throw new Error('No diagnosis approval');
  const finished = await execute({
    action: 'decide',
    approval: pending.gate.id,
    decision: 'approve',
  });
  const rounds = new RoundReader(runId, worker, receipts, blobs);
  const selection = bugTriageWorkflow.evidence!(finished.snapshot.values, {
    ...input,
    nodes,
    archive: worker.archive!,
    manifestDigest: run.manifestDigest,
    read: blobs.read.bind(blobs),
  });
  if (!selection?.verification) throw new Error('Missing repair evidence');
  const producer = {
    role: 'fix',
    key: selection.candidate.key,
    node: revision.node,
    inputs: { diagnosis, reproduction },
  };
  const check = {
    ...selection.verification,
    node: definition.steps.nodes.verify!,
    inputs: {
      candidate: worker.archive!.committed(producer.key, producer.node.runner).output('candidate'),
    },
  };

  const changed = { ...check.node, config: { ...check.node.config, args: ['-s', 'changed'] } };
  expect(() =>
    rounds.commandEvaluation(producer, 'candidate', { ...check, node: changed }, run),
  ).toThrow(/committed evidence/);
  expect(() =>
    rounds.commandEvaluation(producer, 'candidate', check, {
      ...run,
      manifestDigest: digest('other'),
    }),
  ).toThrow(/committed evidence/);
  return rounds.commandEvaluation(producer, 'candidate', check, run);
}

function validation(
  root: string,
  data: ReturnType<typeof setup>,
  project: ProjectMemory,
): ValidationPlan {
  const { workflow, policy, options } = data;
  const assets = new TemplateAssets({});
  const source = assets.entry({ text: ' retainedToken \n' });
  const nodes = bugTriageExecutionNodes(workflow, assets);

  const { steps } = readWorkflow(
    data.config,
    JSON.stringify(sampleConfig(workflow)),
    options.runners,
    { workflows },
  ).original;
  const scope = data.scope;
  const target = { workflow: workflow.template, role: 'fix', node: nodes.fix, ...scope };
  const hypothesis = {
    basis: 'observations' as const,
    summary: 'Check the token without surrounding spaces',
    change: {
      kind: 'prompt' as const,
      text: 'Trim surrounding spaces when repairing the token.',
    },
  };
  const evidence = project.exportDevelopment({
    ...scope,
    workflow: workflow.template,
    role: 'fix',
    topics,
  }).documents[0]!;
  const study = {
    hypothesis: {
      mechanism: 'Trim whitespace',
      prediction: 'Pass the token check',
      guard: 'Preserve token letters',
      evidence: [evidence.id],
      asset: { kind: 'prompt' as const, id: 'fix-prompt' },
    },
    split: sampleSplit(evidence.document.taskDigest!, source.digest),
  };
  const nomination = project.rsi.preview({
    ...hypothesis,
    ...study,
    original: workflow.fix.prompt,
    topics,
    target,
  });
  if (!nomination.eligible) throw new Error('Missing development evidence');
  const heldPolicy = join(root, 'held.json');
  const grant = { runner: nodes.fix.runner, nodeDigest: nomination.variants.proposed };
  writeFileSync(
    heldPolicy,
    JSON.stringify({ ...policy, trustedExecution: [...policy.trustedExecution, grant] }),
  );
  const owner = loadHostPolicy(heldPolicy);
  const evalSpecDigest = digest(nodes.verify);
  const plan: ValidationPlan = {
    ...hypothesis,
    ...study,
    profile: 'repair',
    role: 'fix',
    revision: digest([owner.sourceDigest, source, nodes]),
    cases: [{ taskDigest: source.digest, gate: { evalSpecDigest } }],
    rule: {
      id: 'new_repair',
      revision: digest('one-more-fixed'),
      allowFailedBaseline: true,
      evaluate([pair]) {
        if (!pair || pair.baseline.passed || !pair.proposed.passed)
          return { decision: 'reject', reason: 'unchanged' };
        return { decision: 'accept', reason: 'repaired' };
      },
    },
    async prepare({ planId, rule, check }) {
      if (!rule) throw new Error('Expected repair gate');
      const controls = {
        planId,
        revision: plan.revision,
        policy: owner,
        runners: options.runners,
        workflow: workflow.template,
        roles: nodes,
        ...scope,
        autonomous: ['diagnose', 'fix'],
        check,
      };
      return prepareLocalTrials(controls, async session => {
        const anchor = session();
        for (const asset of assets.blobs.values())
          await anchor.blobs.putBytes(asset.bytes, asset.digest);
        const definition = {
          source,
          maxIterations: 1,
          steps,
        };
        const preparation = await executeRegistered(
          bugTriageWorkflow,
          steps,
          { runId: anchor.runId, source, maxIterations: 1, parameters: steps.parameters },
          anchor,
          { action: 'run' },
          false,
        );
        expect(preparation.snapshot.next).toEqual(['review']);
        const { diagnosis, reproduction } = preparation.snapshot.values;
        const origin = { diagnosis, reproduction };
        const sourceCheckpoint = preparation.snapshot.config.configurable?.checkpoint_id;
        if (typeof sourceCheckpoint !== 'string') throw new Error('Missing review checkpoint');
        const holdout = {
          taskDigest: source.digest,
          gate: { ...rule, evalSpecDigest },
          sourceCheckpoint,
          controlsDigest: anchor.manifestDigest,
          memoryDigest: anchor.memory.manifest.snapshots.fix!,
          evaluator: nodes.verify.runner,
        };
        const run: PreparedTrial['run'] = async (reader, proposalId) => {
          const revisions = reader.variants(target, proposalId);
          const { experimentDigest } = revisions.tests[0]!;
          const arm = async (side: 'baseline' | 'proposed') => {
            const branch = session(digest([experimentDigest, side]));
            const result = await measure(branch, definition, origin, revisions[side]);
            const token = anchor.blobs.read(result.candidate.ref.digest, 1024).toString();
            expect(token).toBe(side === 'proposed' ? 'retainedToken' : ' retainedToken \n');
            expect(result.evaluation.metrics).toStrictEqual({});
            expect(result.evaluation.hardPassed).toBe(side === 'proposed');
            return { ...result, sourceCheckpoint, experimentDigest };
          };
          return { baseline: await arm('baseline'), proposed: await arm('proposed') };
        };
        return [{ holdout, run }];
      });
    },
  };
  return plan;
}

it('[os-agent] validates a fix on a held-out token using two reviewed branches, real 1/0 exits and no numeric score', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adf-repair-rsi-'));
  const data = setup(root);
  const { workspace, workflow, policy } = data;
  const project = MemoryHost.open(policy.memory);
  try {
    await development(workspace);
    const scope = { workflow: workflow.template, role: 'fix', topics, ...data.scope };
    const before = project.exportDevelopment(scope);
    expect(before.documents).toHaveLength(1);
    const plan = validation(root, data, project);
    const app = new Workbench(
      workspace,
      {
        run: false,
        resume: false,
        cancel: false,
        decide: false,
        memory: true,
        rsi: true,
        validate: true,
      },
      undefined,
      [plan],
    );
    const view = await app.learning({});
    const fix = view.options.find(item => item.role === 'fix')!.id;
    const page = await app.learning({ scope: fix });
    if (!('scope' in page) || !page.releases) throw new Error('Missing plan');
    const selected = page.releases.candidates[0]!;
    if (!('id' in selected)) throw new Error('No eligible proposal');
    await app.validate({ id: selected.id, scope: fix });
    const after = await app.learning({ scope: fix });
    expect(after).toMatchObject({
      releases: {
        versions: [],
        proposals: [
          {
            review: {
              accepted: true,
              joint: true,
              reasons: ['repaired'],
              impact: { baselinePassed: 0, proposedPassed: 1 },
            },
          },
        ],
      },
    });
    expect(JSON.stringify(after)).not.toContain('retainedToken');
    expect(project.exportDevelopment(scope)).toEqual(before);
  } finally {
    project.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 45000);
