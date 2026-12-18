import { MemorySaver } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import {
  type CompilerOptExecutor,
  type CompilerOptSpec,
  createCompilerOptGraph,
} from '../src/workflow/compiler-opt.js';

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
