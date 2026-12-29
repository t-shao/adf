import { fileURLToPath } from 'node:url';
import type { EvaluationCandidate } from '@adf/experiment';
import { MemorySaver } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import type {
  CompilerOptExecutor,
  CompilerOptSpec,
  Winner,
} from '../../../examples/compiler-opt/graph.mjs';

const graphModule = fileURLToPath(
  new URL('../../../examples/compiler-opt/graph.mjs', import.meta.url),
);
const pairModule = fileURLToPath(
  new URL('../../../examples/compiler-opt/prompt-pair.mjs', import.meta.url),
);
type Preview = {
  nodes: Record<string, { metadata?: unknown }>;
  edges: readonly unknown[];
  drawMermaid(): string;
};

// The sample declarations cover the executor but omit the graph and cohort factories.
const {
  createCompilerOptGraph,
  previewCompilerOpt,
}: {
  createCompilerOptGraph(
    executor: CompilerOptExecutor,
    saver: MemorySaver,
    options?: { interruptBeforeEvaluate?: boolean },
  ): {
    invoke(
      input: { spec: CompilerOptSpec } | null,
      options: typeof config,
    ): Promise<{
      endReason: string;
      iteration: number;
      incumbent: Winner | null;
    }>;
    getState(options: typeof config): Promise<{ next: readonly string[] }>;
    getGraphAsync(): Promise<Preview>;
  };
  previewCompilerOpt(): Promise<Preview>;
} = await import(graphModule);

type Arm = { candidate: EvaluationCandidate };
const {
  createCompilerPromptCohort,
}: {
  createCompilerPromptCohort(
    identity: string,
    spec: CompilerOptSpec,
    saver: MemorySaver,
    prepare: CompilerOptExecutor['prepare'],
    memoryDigest: string,
  ): {
    prepareSource(): Promise<string>;
    runArm(label: string, checkpoint: string, executor: () => CompilerOptExecutor): Promise<Arm>;
    readArm(label: string, checkpoint: string): Promise<Arm>;
  };
} = await import(pairModule);

const ref = (id: string, digest = 'a'.repeat(64)) => ({ id, version: 1, digest });
const spec: CompilerOptSpec = {
  runId: 'compiler-test',
  source: ref('source'),
  maxIterations: 4,
  evalSpecDigest: 'b'.repeat(64),
  metric: 'score',
  direction: 'maximize',
};
const config = { configurable: { thread_id: spec.runId }, recursionLimit: 30 };

function fixture(scores: readonly number[], hardFailure: readonly number[] = []) {
  return {
    prepare: vi.fn<CompilerOptExecutor['prepare']>(async () => ref('baseline')),
    generate: vi.fn<CompilerOptExecutor['generate']>(async ({ iteration }) => ({
      ref: ref(`candidate-${iteration}`),
      attemptId: `generator-${iteration}`,
      envelopeDigest: 'c'.repeat(64),
    })),
    evaluate: vi.fn<CompilerOptExecutor['evaluate']>(async ({ spec, iteration, candidate }) => ({
      ref: ref(`report-${iteration}`),
      attemptId: `evaluator-${iteration}`,
      candidate: candidate.ref,
      candidateAttemptId: candidate.attemptId,
      generatorEnvelopeDigest: candidate.envelopeDigest,
      evaluator: { id: 'fixture', version: 1, envelopeDigest: 'd'.repeat(64) },
      evalSpecDigest: spec.evalSpecDigest,
      hardPassed: !hardFailure.includes(iteration),
      metrics: { score: scores[iteration - 1]! },
    })),
    consume: vi.fn<CompilerOptExecutor['consume']>(async ({ winner }) =>
      ref('consume', winner.candidate.ref.digest),
    ),
  };
}

it('previews the native compiler topology without invoking an operation or reading a run', async () => {
  const executor = fixture([]);
  const graph = createCompilerOptGraph(executor, new MemorySaver());
  const native = await graph.getGraphAsync();
  const preview = await previewCompilerOpt();
  expect(Object.keys(preview.nodes)).toEqual(Object.keys(native.nodes));
  expect(preview.edges).toEqual(native.edges);
  expect(preview.nodes.prepare?.metadata).toMatchObject({
    adfStep: { kind: 'worker', role: 'prepare' },
  });
  expect(preview.drawMermaid()).toBe(native.drawMermaid());
  for (const operation of Object.values(executor)) expect(operation).not.toHaveBeenCalled();
});

it('preserves first tied accepted candidate and does not promote hard failure', async () => {
  const executor = fixture([1, 2, 2, 100], [4]);
  const graph = createCompilerOptGraph(executor, new MemorySaver());
  const result = await graph.invoke({ spec }, config);
  expect(result.endReason).toBe('budget_exhausted');
  expect(result.incumbent?.candidate.ref.id).toBe('candidate-2');
  expect(result.incumbent?.evaluation.ref.id).toBe('report-2');
  expect(executor.generate.mock.calls.map(([operation]) => operation.incumbent?.id)).toEqual([
    undefined,
    'candidate-1',
    'candidate-2',
    'candidate-2',
  ]);
  expect(executor.consume).toHaveBeenCalledTimes(1);
});

it('ends without consuming when everything fails; minimizes and stops early when eligible', async () => {
  const failed = fixture([1, 1, 1, 1], [1, 2, 3, 4]);
  const empty = await createCompilerOptGraph(failed, new MemorySaver()).invoke({ spec }, config);
  expect(empty.endReason).toBe('no_valid_candidate');
  expect(failed.consume).not.toHaveBeenCalled();
  const executor = fixture([1, 2, 3, 0], [1]);
  const early = await createCompilerOptGraph(executor, new MemorySaver()).invoke(
    {
      spec: { ...spec, direction: 'minimize', routerThreshold: 2 },
    },
    config,
  );
  expect(early.endReason).toBe('target_met');
  expect(early.iteration).toBe(2);
  expect(early.incumbent?.score).toBe(2);
});

it('reopens committed graph checkpoint without regenerating its candidate', async () => {
  const executor = fixture([1, 2]);
  const checkpointer = new MemorySaver();
  const graph = createCompilerOptGraph(executor, checkpointer, { interruptBeforeEvaluate: true });
  await graph.invoke({ spec: { ...spec, maxIterations: 2 } }, config);
  expect((await graph.getState(config)).next).toEqual(['evaluate']);
  expect(executor.generate).toHaveBeenCalledTimes(1);
  expect(executor.evaluate).not.toHaveBeenCalled();
  const reopened = createCompilerOptGraph(executor, checkpointer, {
    interruptBeforeEvaluate: true,
  });
  await reopened.invoke(null, config);
  expect((await reopened.getState(config)).next).toEqual(['evaluate']);
  await reopened.invoke(null, config);
  expect((await reopened.getState(config)).next).toEqual([]);
  expect(executor.prepare).toHaveBeenCalledTimes(1);
  expect(executor.generate).toHaveBeenCalledTimes(2);
  expect(executor.evaluate).toHaveBeenCalledTimes(2);
  expect(executor.consume).toHaveBeenCalledTimes(1);
});

it('rejects wrong candidate identity even when both artifacts have the same bytes', async () => {
  const executor = fixture([1]);
  executor.evaluate.mockImplementationOnce(async ({ candidate, spec }) => ({
    ref: ref('report'),
    attemptId: 'evaluator',
    evalSpecDigest: spec.evalSpecDigest,
    candidate: { ...candidate.ref, id: 'unrelated' },
    candidateAttemptId: candidate.attemptId,
    generatorEnvelopeDigest: candidate.envelopeDigest,
    evaluator: { id: 'fixture', version: 1, envelopeDigest: 'd'.repeat(64) },
    hardPassed: true,
    metrics: { score: 100 },
  }));
  await expect(
    createCompilerOptGraph(executor, new MemorySaver()).invoke({ spec }, config),
  ).rejects.toThrow('attribution mismatch');
  expect(executor.consume).not.toHaveBeenCalled();
});

it('requires a single read-only development snapshot before dispatching any controlled arm', async () => {
  const executor = fixture([1]);
  const memoryDigest = 'e'.repeat(64);
  expect(() =>
    createCompilerPromptCohort('c'.repeat(64), spec, new MemorySaver(), executor.prepare, [
      memoryDigest,
    ] as unknown as string),
  ).toThrow(/identity/);
  const cohort = createCompilerPromptCohort(
    'c'.repeat(64),
    spec,
    new MemorySaver(),
    executor.prepare,
    memoryDigest,
  );
  const checkpoint = await cohort.prepareSource();
  for (const memory of [
    { digest: memoryDigest, readOnly: false },
    { digest: 'd'.repeat(64), readOnly: true },
  ]) {
    await expect(
      cohort.runArm('proposed', checkpoint, () => ({ ...executor, memory })),
    ).rejects.toThrow(/read-only/);
  }
  await expect(cohort.runArm('baseline', checkpoint, () => executor)).rejects.toThrow(/read-only/);
  expect(executor.generate).not.toHaveBeenCalled();
  const shared: CompilerOptExecutor = {
    ...executor,
    memory: { digest: memoryDigest, readOnly: true },
    generate: async input => ({ ...(await executor.generate(input)), memoryDigest }),
  };
  const result = await cohort.runArm('baseline', checkpoint, () => shared);
  expect(result.candidate.memoryDigest).toBe(memoryDigest);
  expect(executor.prepare).toHaveBeenCalledTimes(1);
  expect(executor.generate.mock.calls[0]?.[0].baseline).toEqual(ref('baseline'));
  await expect(cohort.runArm('proposed', 'stale', () => shared)).rejects.toThrow(/checkpoint/);
  expect(executor.generate).toHaveBeenCalledTimes(1);
  expect(executor.evaluate).toHaveBeenCalledTimes(1);
  expect((await cohort.readArm('baseline', checkpoint)).candidate.memoryDigest).toBe(memoryDigest);
});
