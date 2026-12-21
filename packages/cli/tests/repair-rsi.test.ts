import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import {
  bugTriageWorkerOperations,
  createBugTriageGraph,
  executeBoundWorkflow,
  loadHostPolicy,
  MemoryHost,
  type ProjectMemory,
  type Revision,
  RoundReader,
} from '@adf/runtime/host';
import { expect, it } from 'vitest';
import { type LocalTrial, prepareLocalTrials } from '../src/improvement/local.js';
import type { PreparedTrial, ValidationPlan } from '../src/improvement/validation.js';
import { TemplateAssets } from '../src/templates/assets.js';
import { bugTriageExecutionNodes } from '../src/templates/bug-triage.js';
import { Workbench } from '../src/web/workbench.js';
import { executeWorkflowHost } from '../src/workflow-host.js';
import { Workspace } from '../src/workspace.js';
import { fixture, topics } from './memory-fixture.js';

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
  writeFileSync(config, JSON.stringify({ ...workflow, input: { text: ' dev \n' } }));
  writeFileSync(
    registry,
    JSON.stringify({ repair: { config, policy: options.policyPath, runners: options.runners } }),
  );
  const workspace = new Workspace(join(root, 'state'), registry, true);
  return { ...data, workspace };
}

async function development(workspace: Workspace) {
  const run = await workspace.write(writer => writer.submit('repair', 'development'));
  const { owner } = workspace.binding(run.runId);
  let status = run.status;
  for (const role of ['diagnose', 'review', 'fix']) {
    const { approval } = status;
    if (!approval?.id) throw new Error('Missing owner review');
    if (role === 'review') expect(approval.diagnosis).toBeDefined();
    else expect(approval.value).toMatchObject({ step: role });
    status = await executeWorkflowHost({
      ...owner,
      action: 'decide',
      approval: approval.id,
      decision: 'approve',
    });
  }
  expect(status.status).toBe('budget_exhausted');
}

async function measure(
  run: LocalTrial,
  definition: {
    source: ReturnType<TemplateAssets['entry']>;
    maxIterations: number;
    steps: { kind: 'bug-triage'; nodes: ReturnType<typeof bugTriageExecutionNodes> };
  },
  origin: {
    diagnosis: string;
    source: string;
    reproduction: string;
    iteration: number;
    maxIterations: number;
  },
  revision: Revision,
) {
  const { blobs, receipts, worker, memory, checkpointer, runId } = run;
  for (const text of revision.texts) await blobs.putBytes(Buffer.from(text));
  const nodes = { ...definition.steps.nodes, fix: revision.node };
  const graph = createBugTriageGraph(
    bugTriageWorkerOperations(worker, nodes, { memory }),
    checkpointer,
  );
  await graph.updateState({ configurable: { thread_id: runId } }, { ...origin, runId }, 'diagnose');
  const control = { ...definition, steps: { ...definition.steps, nodes } };
  const pending = await executeBoundWorkflow(control, run, { action: 'resume' });
  expect(pending.snapshot.next).toEqual(['review']);
  expect(receipts.launches(runId)).toStrictEqual([]);
  const analysis = await worker.resolveIdentity(pending.snapshot.values.diagnosis);
  expect(blobs.read(analysis.digest, 1024).toString()).toBe('The token includes extra whitespace.');
  if (!pending.gate?.id) throw new Error('No diagnosis approval');
  const finished = await executeBoundWorkflow(control, run, {
    action: 'decide',
    approval: pending.gate.id,
    decision: 'approve',
  });
  const rounds = new RoundReader(runId, worker, receipts, blobs);
  const values = finished.snapshot.values;
  const replaced = {
    ...nodes,
    verify: { ...nodes.verify, config: { ...nodes.verify.config, args: ['-s', 'changed'] } },
  };
  await expect(rounds.repairEvaluation(values, replaced, run)).rejects.toThrow(/binding/);
  await expect(
    rounds.repairEvaluation(values, nodes, { ...run, manifestDigest: digest('other') }),
  ).rejects.toThrow(/binding/);
  return rounds.repairEvaluation(values, nodes, run);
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

  const target = { workflow: workflow.template, role: 'fix', node: nodes.fix };
  const hypothesis = {
    basis: 'observations' as const,
    summary: 'Check the token without surrounding spaces',
    change: {
      kind: 'prompt' as const,
      text: 'Trim surrounding spaces when repairing the token.',
    },
  };
  const nomination = project.rsi.preview({ ...hypothesis, topics, target });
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
          steps: { kind: 'bug-triage' as const, nodes },
        };
        const preparation = await executeBoundWorkflow(definition, anchor, { action: 'run' });
        expect(preparation.snapshot.next).toEqual(['review']);
        const { diagnosis, reproduction, source: entry } = preparation.snapshot.values;
        const origin = { diagnosis, reproduction, source: entry, iteration: 0, maxIterations: 1 };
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
    const scope = { workflow: workflow.template, role: 'fix', topics };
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
