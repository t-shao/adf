import { createHash } from 'node:crypto';
import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import {
  type ArchivedAttempt,
  type BoundRun,
  type RunArchive,
  samePointer,
  type TaskInput,
  taskArtifact,
} from '@adf/runtime/host';
import { MemorySaver } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { bugTriageWorkflow } from '../../../examples/bug-triage/workflow.mjs';
import { RunCatalog } from '../src/analysis/catalog.js';
import { baseView } from '../src/analysis/model.js';
import { TemplateAssets } from '../src/templates/assets.js';
import type { WorkflowManifest } from '../src/workflow-directory.js';
import { executeGraph, WorkflowInspector } from '../src/workflow-host.js';
import { inspectRun, publishedRound } from '../src/workflow-inspection.js';
import { materialSources } from '../src/workflows/execution.js';
import { workflows } from './sample-workflows.js';

function file(id: string, producerAttemptId: string, parents: ArtifactRef[] = []): ArtifactRef {
  return { id, version: 1, kind: 'file', digest: digest(id), producerAttemptId, parents };
}

function attempt(attemptId: string, outputs: Record<string, ArtifactRef>, text?: string) {
  return {
    attemptId,
    envelopeDigest: digest(attemptId),
    result: { status: 'succeeded', outcome: 'pass', outputs },
    output: (port: string) => outputs[port]!,
    ref: (port: string) => ({ attemptId, port, digest: outputs[port]!.digest }),
    text: (port: string) => (port === 'strategy' ? text : undefined),
  } as ArchivedAttempt;
}

const strategy = '优化🚀'.repeat(50);

function compilerFixture(agent = false) {
  const entry: TaskInput = {
    entry: true,
    name: 'source',
    kind: 'file',
    roles: [],
    mode: 'reference',
    verified: true,
    resource: { root: '/fixture', path: 'entry.c' },
    sha256: createHash('sha256').update('input').digest('hex'),
  };
  const source = taskArtifact(entry);
  const evalSpecDigest = digest('eval');
  const parameters = { evalSpec: { metric: 'speedup', direction: 'maximize' } };
  const nodes = {
    prepare: {
      runner: { id: 'shell-exec', version: 1 },
      config: {},
      outputs: { baseline: { kind: 'file' } },
    },
    generate: {
      runner: { id: agent ? 'codex' : 'shell-exec', version: 1 },
      outputs: { candidate: { kind: 'file' }, strategy: { kind: 'text' } },
      config: { memory: { topics: ['speed'] } },
    },
    evaluate: {
      runner: { id: 'shell-evaluator', version: 1 },
      config: { evalSpecDigest },
      outputs: { report: { kind: 'eval-report' } },
    },
    consume: {
      runner: { id: 'shell-exec', version: 1 },
      config: {},
      outputs: { consumed: { kind: 'file' } },
    },
  };
  const feedback = vi.fn();
  const manifest = {
    runId: 'compiler',
    workflow: {
      source,
      maxIterations: 1,
      steps: {
        id: 'compiler-opt',
        revision: 'v1',
        kind: 'registered',
        parameters,
        nodes,
        evaluation: { roles: ['prepare', 'evaluate', 'consume'], conditions: {} },
      },
    },
    task: {
      inputs: [entry],
      evidence: true,
      inputDigest: digest('task'),
      revision: digest('revision'),
    },
  } as unknown as WorkflowManifest;
  const baseline = { ...file('baseline', 'prepare', [source]), digest: entry.sha256 };
  const candidate = file('candidate', 'generate', [baseline]);
  const evalReport = {
    candidatePointer: candidate,
    generatorEnvelopeDigest: digest('generate'),
    evalSpecDigest,
    evaluator: { ...nodes.evaluate.runner, envelopeDigest: digest('evaluate') },
    hardGatePassed: true,
    metrics: { speedup: 0.5, secret: 99 },
  };
  const report = {
    ...file('report', 'evaluate', [candidate]),
    kind: 'eval-report' as const,
    evalReport,
    digest: digest(evalReport),
  };
  const attempts = new Map([
    ['prepare', attempt('prepare', { baseline })],
    [
      'generate',
      attempt('generate', { candidate, strategy: file('strategy', 'generate') }, strategy),
    ],
    ['evaluate', attempt('evaluate', { report })],
    [
      'consume',
      attempt('consume', {
        consumed: { ...file('consumed', 'consume', [candidate]), digest: candidate.digest },
      }),
    ],
  ]);
  const manifestDigest = digest(manifest);
  const archive = {
    committed: (key: string) => attempts.get(JSON.parse(key)[2])!,
    context: (role: keyof typeof nodes) => ({
      role,
      manifestDigest,
      nodeDigest: digest(nodes[role]),
    }),
    consumed: (role: string, input: ArtifactRef, port: string) => {
      if (role === 'prepare') return port === 'source' && samePointer(source, input);
      if (role === 'generate') return port === 'baseline' && samePointer(baseline, input);
      return role === 'consume' && port === 'best' && samePointer(candidate, input);
    },
    verifiedReport: () => report,
  };
  const run = {
    manifestDigest,
    runId: manifest.runId,
    checkpointer: new MemorySaver(),
    blobs: { verify: vi.fn(), read: vi.fn() },
    receipts: { launches: () => [] },
    memory: {
      bind: (request: unknown) => request,
      assertOutput: vi.fn(),
      evaluationPolicy: () => ({}),
      materialPorts: () => ['candidate'],
      observeBatch: feedback,
    },
    worker: {
      archive,
      recordIdentity: vi.fn(),
      executeStep: ({ role }: { role: string }) => {
        const { attemptId, envelopeDigest, result } = attempts.get(role)!;
        return { attemptId, envelopeDigest, ...result };
      },
    },
  } as unknown as BoundRun;
  const execute = (action: 'run' | 'status' | 'resume', expose = true) =>
    executeGraph(manifest, run, { action }, workflows, false, expose);
  return { execute, archive, baseline, source, feedback, manifest, run };
}

it('checks a reference descriptor and its materialized baseline on completion, status and resume', async () => {
  const { execute, archive, baseline, source, feedback } = compilerFixture();
  expect(source.digest).not.toBe(baseline.digest);
  const result = await execute('run');
  expect(result.result.status).toBe('verified');
  expect((await execute('status')).result).toStrictEqual(result.result);
  expect((await execute('resume')).result).toStrictEqual(result.result);
  const fact = feedback.mock.calls[0]![0][0].feedback.fact;
  expect(fact).toContain('Objective speedup=0.5 (maximize).');
  expect(fact).not.toContain('secret');
  vi.spyOn(archive, 'consumed').mockReturnValueOnce(false);
  await expect(execute('status')).rejects.toThrow('Compiler baseline mismatch');
  baseline.digest = source.digest;
  await expect(execute('resume')).rejects.toThrow('Compiler baseline mismatch');
});

it.each([true, false])(
  'projects only authorized delivery strategy without reading history (agent=%s)',
  async agent => {
    const { execute, manifest, run } = compilerFixture(agent);
    await execute('run');
    const read = vi.spyOn(WorkflowInspector.prototype, 'read');
    try {
      for (const expose of [true, false]) {
        const state = await execute('status', expose);
        const inspection = await inspectRun(
          manifest,
          run.receipts,
          state.snapshot,
          state.history,
          false,
          {
            expose,
            history: false,
            fingerprints: new Map(),
            ...(state.verified?.strategy && { strategy: state.verified.strategy }),
          },
        );
        expect(inspection.history).toBeUndefined();
        read.mockResolvedValueOnce({
          status: { ...state.result, delivery: state.verified!.delivery },
          inspection,
        } as Awaited<ReturnType<WorkflowInspector['read']>>);
        const catalog = new RunCatalog({ dataDir: '/fixture', policyPath: '/fixture/policy' });
        const view = { ...baseView, columns: ['strategy', 'strategySource'] };
        const result = await catalog.clientResults(view, 0, 1);
        expect(read).toHaveBeenLastCalledWith(expect.anything(), false);
        expect(result.rows[0]!.values).toStrictEqual(
          expose
            ? {
                strategy: Array.from(strategy).slice(0, 120).join(''),
                strategySource: agent ? 'agent' : 'workflow',
              }
            : { strategy: null, strategySource: null },
        );
      }
    } finally {
      read.mockRestore();
    }
  },
);

it('publishes only the repair and keeps regression on the evidence round', () => {
  const diagnosis = file('diagnosis', 'diagnose');
  const candidate = file('candidate', 'fix', [diagnosis]);
  const regression = file('regression', 'verify', [candidate]);
  const attempts = new Map([
    ['diagnose', attempt('diagnose', { diagnosis })],
    ['fix', attempt('fix', { candidate })],
    ['verify', attempt('verify', { regression })],
  ]);
  const archive = {
    committed: (key: string) => attempts.get(JSON.parse(key)[2]),
    verifiedReport: vi.fn(),
  };
  const command = { executable: '/bin/cp', args: ['{{input.candidate}}', '{{output.regression}}'] };
  const generator = { runner: 'shell-exec', command };
  const parameters = {
    diagnose: generator,
    fix: generator,
    reproduce: command,
    verify: { ...command, regression: true },
  };
  const nodes = bugTriageWorkflow.bind!(parameters, new TemplateAssets({}));
  const state = {
    runId: 'repair',
    outcome: 'verified',
    iteration: 1,
    rounds: [{ iteration: 1, decision: 'pass' }],
  };
  const evidence = {
    archive: archive as unknown as RunArchive,
    nodes,
    parameters,
    runId: state.runId,
    source: file('source', 'entry'),
    maxIterations: 1,
    manifestDigest: digest('manifest'),
    read: vi.fn(),
  };
  const completion = bugTriageWorkflow.complete(state, evidence);
  if (completion.status !== 'verified') throw new Error('Expected verified repair');
  expect(completion.outputs.map((output: { port: string }) => output.port)).toStrictEqual([
    'candidate',
  ]);
  expect(bugTriageWorkflow.evidence!(state, evidence)?.attachment?.port).toBe('regression');
  expect(publishedRound(undefined, regression.digest)).toBe(false);
});

it('selects granted materials by pointer and rejects ambiguous non-candidate ports', () => {
  const parent = file('origin', 'upstream');
  const alias = { ...parent, id: 'alias' };
  const otherVersion = { ...parent, version: 2 };
  const candidate = file('candidate', 'producer', [parent]);
  const producer = attempt('producer', { candidate, strategy: file('strategy', 'producer') });
  const verifier = attempt('verifier', {
    candidate: file('collision', 'verifier'),
    report: file('report', 'verifier'),
    strategy: file('other', 'verifier'),
  });
  const upstream = attempt('upstream', { parent, alias, otherVersion });
  const archive = {
    context: () => ({ inputs: { parent } }),
    attempt: () => upstream,
  } as unknown as RunArchive;
  const select = (ports: string[]) =>
    materialSources(archive, producer, verifier, 'candidate', ports);
  expect(select(['candidate'])).toStrictEqual({ candidate: 'producer' });
  expect(select(['candidate', 'parent', 'alias', 'otherVersion', 'report'])).toStrictEqual({
    candidate: 'producer',
    parent: 'upstream',
    report: 'verifier',
  });
  expect(() => select(['strategy'])).toThrow(/Ambiguous Memory source port: strategy/);
  const collision = attempt('verifier', { parent: file('other', 'verifier') });
  expect(() => materialSources(archive, producer, collision, 'candidate', ['parent'])).toThrow(
    /Ambiguous/,
  );
});
