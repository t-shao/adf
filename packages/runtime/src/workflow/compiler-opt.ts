import {
  assertAttribution,
  type EvaluationCandidate as Candidate,
  type EvaluationEvidence as Evaluation,
  type EvaluationObjective,
} from '@adf/experiment';
import { Annotation, type BaseCheckpointSaver, END, START, StateGraph } from '@langchain/langgraph';
import { ExecutionDeclined } from '../host/review.js';
import { traceNode } from '../observability/tracing.js';
import { stepMetadata } from './inspection.js';
import { compilerKey } from './keys.js';

export { compilerKey };

export interface CompilerArtifact {
  readonly id: string;
  readonly version: number;
  readonly digest: string;
}

export interface CompilerOptSpec extends EvaluationObjective {
  readonly runId: string;
  readonly source: CompilerArtifact;
  readonly maxIterations: number;
  readonly routerThreshold?: number;
}

interface Operation {
  readonly spec: CompilerOptSpec;
  readonly operationKey: string;
}

export interface Winner {
  readonly candidate: Candidate;
  readonly evaluation: Evaluation;
  readonly score: number;
}

/** Operations must return authenticated succeeded receipts from the trusted executor.
 * Each operation key must commit once; retrying the key must return the same receipt. */
export interface CompilerOptExecutor {
  readonly memory?: { readonly digest: string; readonly readOnly: boolean };
  prepare(input: Operation): Promise<CompilerArtifact>;
  generate(
    input: Operation & {
      readonly iteration: number;
      readonly baseline: CompilerArtifact;
      readonly incumbent?: CompilerArtifact;
    },
  ): Promise<Candidate>;
  evaluate(
    input: Operation & { readonly iteration: number; readonly candidate: Candidate },
  ): Promise<Evaluation>;
  consume(input: Operation & { readonly winner: Winner }): Promise<CompilerArtifact>;
}

const State = Annotation.Root({
  spec: Annotation<CompilerOptSpec>(),
  baseline: Annotation<CompilerArtifact>(),
  iteration: Annotation<number>(),
  candidate: Annotation<Candidate>(),
  evaluation: Annotation<Evaluation>(),
  incumbent: Annotation<Winner | null>(),
  consumed: Annotation<CompilerArtifact>(),
  experimentSourceCheckpoint: Annotation<string>(),
  endReason: Annotation<
    'target_met' | 'budget_exhausted' | 'no_valid_candidate' | 'rejected' | null
  >(),
});

function operation(spec: CompilerOptSpec, role: string, iteration: number): Operation {
  return { spec, operationKey: compilerKey(spec.runId, role, iteration) };
}

function atLeast(spec: CompilerOptSpec, score: number, threshold: number): boolean {
  return spec.direction === 'maximize' ? score >= threshold : score <= threshold;
}

export function selectCandidate(
  spec: CompilerOptSpec,
  candidate: Candidate,
  evaluation: Evaluation,
  incumbent: Winner | null,
) {
  const score = Object.hasOwn(evaluation.metrics, spec.metric)
    ? evaluation.metrics[spec.metric]
    : undefined;
  const eligible = evaluation.hardPassed === true && score !== undefined && Number.isFinite(score);
  const best =
    eligible && (!incumbent || (score !== incumbent.score && atLeast(spec, score, incumbent.score)))
      ? { candidate, evaluation, score }
      : incumbent;
  return { score, eligible, best };
}

export function createCompilerOptGraph(
  executor: CompilerOptExecutor,
  checkpointer: BaseCheckpointSaver,
  options: {
    readonly interruptBeforeEvaluate?: boolean;
    readonly interruptAfterPrepare?: boolean;
    /** Host-verified completed selection. Never restore pending operations or budget. */
    readonly start?: { readonly baseline: CompilerArtifact; readonly incumbent: Winner | null };
  } = {},
) {
  return compilerDefinition(() => executor, options.start).compile({
    checkpointer,
    ...(options.interruptBeforeEvaluate ? { interruptBefore: ['evaluate'] } : {}),
    ...(options.interruptAfterPrepare ? { interruptAfter: ['prepare'] } : {}),
  });
}

export function previewCompilerOpt() {
  return compilerDefinition(() => {
    throw new Error('A preview has no compiler executor');
  })
    .compile()
    .getGraphAsync();
}

function compilerDefinition(
  operations: () => CompilerOptExecutor,
  start?: { readonly baseline: CompilerArtifact; readonly incumbent: Winner | null },
) {
  const step = stepMetadata<typeof State.State>();
  return new StateGraph(State)
    .addNode(
      'prepare',
      traceNode('prepare', async ({ spec }: typeof State.State) => {
        if (
          !spec.runId ||
          !spec.metric ||
          !/^[a-f0-9]{64}$/.test(spec.evalSpecDigest) ||
          !Number.isSafeInteger(spec.maxIterations) ||
          spec.maxIterations < 1 ||
          (spec.direction !== 'minimize' && spec.direction !== 'maximize') ||
          (spec.routerThreshold !== undefined && !Number.isFinite(spec.routerThreshold))
        ) {
          throw new Error('Invalid compiler optimization specification');
        }
        return {
          baseline: start?.baseline ?? (await operations().prepare(operation(spec, 'prepare', 0))),
          iteration: 0,
          incumbent: start?.incumbent ?? null,
          endReason: null,
        };
      }),
      step(
        start ? 'state' : { worker: 'prepare' },
        ['spec'],
        ['baseline', 'iteration', 'incumbent', 'endReason'],
      ),
    )
    .addNode(
      'generate',
      traceNode(
        'generate',
        async ({ spec, iteration, baseline, incumbent }: typeof State.State, span) => {
          const nextIteration = iteration + 1;
          try {
            const candidate = await operations().generate({
              ...operation(spec, 'generate', nextIteration),
              iteration: nextIteration,
              baseline,
              ...(incumbent ? { incumbent: incumbent.candidate.ref } : {}),
            });
            return { candidate, iteration: nextIteration };
          } catch (error) {
            if (error instanceof ExecutionDeclined) {
              span.setAttribute('adf.outcome', 'approval_rejected');
              return { endReason: 'rejected' as const };
            }
            throw error;
          }
        },
      ),
      step(
        { worker: 'generate' },
        ['spec', 'baseline', 'incumbent', 'iteration'],
        ['candidate', 'iteration', 'endReason'],
      ),
    )
    .addNode(
      'evaluate',
      traceNode('evaluate', async ({ spec, iteration, candidate }: typeof State.State, span) => {
        const evaluation = await operations().evaluate({
          ...operation(spec, 'evaluate', iteration),
          iteration,
          candidate,
        });
        assertAttribution(candidate, evaluation, spec.evalSpecDigest);
        span.setAttribute('adf.outcome', evaluation.hardPassed ? 'passed' : 'hard_gate_failed');
        return { evaluation };
      }),
      step({ worker: 'evaluate' }, ['spec', 'candidate', 'iteration'], ['evaluation']),
    )
    .addNode(
      'select',
      traceNode(
        'select',
        ({ spec, iteration, candidate, evaluation, incumbent }: typeof State.State) => {
          const { score, eligible, best } = selectCandidate(spec, candidate, evaluation, incumbent);
          if (
            eligible &&
            score !== undefined &&
            spec.routerThreshold !== undefined &&
            atLeast(spec, score, spec.routerThreshold)
          ) {
            return { incumbent: best, endReason: 'target_met' as const };
          }
          if (iteration === spec.maxIterations) {
            return {
              incumbent: best,
              endReason: best ? ('budget_exhausted' as const) : ('no_valid_candidate' as const),
            };
          }
          return { incumbent: best };
        },
      ),
      step(
        'state',
        ['spec', 'candidate', 'evaluation', 'incumbent', 'iteration'],
        ['incumbent', 'endReason'],
      ),
    )
    .addNode(
      'consume',
      traceNode('consume', async ({ spec, iteration, incumbent }: typeof State.State) => {
        if (!incumbent) throw new Error('Compiler optimization has no winner');
        const consumed = await operations().consume({
          ...operation(spec, 'consume', iteration),
          winner: incumbent,
        });
        if (consumed.digest !== incumbent.candidate.ref.digest)
          throw new Error('Consumed compiler winner mismatch');
        return { consumed };
      }),
      step({ worker: 'consume' }, ['spec', 'incumbent', 'iteration'], ['consumed']),
    )
    .addEdge(START, 'prepare')
    .addEdge('prepare', 'generate')
    .addConditionalEdges(
      'generate',
      ({ endReason }) => (endReason ? 'generation_declined' : 'candidate_ready'),
      { generation_declined: END, candidate_ready: 'evaluate' },
    )
    .addEdge('evaluate', 'select')
    .addConditionalEdges(
      'select',
      ({ endReason }) => {
        if (endReason === 'no_valid_candidate') return 'no_winner';
        return endReason === null ? 'next_round' : 'deliver_winner';
      },
      { no_winner: END, next_round: 'generate', deliver_winner: 'consume' },
    )
    .addEdge('consume', END);
}
