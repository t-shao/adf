import {
  Annotation,
  type BaseCheckpointSaver,
  END,
  interrupt,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { ExecutionDeclined } from '../host/review.js';
import { traceNode } from '../observability/tracing.js';
import { stepMetadata } from './inspection.js';
import { repairKey } from './keys.js';

export { repairKey };

type Ref = string;
export type BugTriageOutcome = 'verified' | 'budget_exhausted' | 'rejected' | 'aborted';
type Keyed = { readonly key: string };
type RepairInputs = {
  readonly reproduction: Ref;
  readonly diagnosis: Ref;
  readonly iteration: number;
  readonly previous?: Ref;
};

/** Implementations must durably deduplicate by key and reject changed input bindings. */
export interface BugTriageOperations {
  reproduce(input: Keyed & { readonly source: Ref }): Promise<Ref>;
  diagnose(input: Keyed & { readonly reproduction: Ref }): Promise<Ref>;
  fix(input: Keyed & RepairInputs): Promise<Ref>;
  verify(
    input: Keyed & {
      readonly candidate: Ref;
      readonly diagnosis?: Ref;
      readonly iteration: number;
    },
  ): Promise<'pass' | 'reject' | 'abort'>;
}

const State = Annotation.Root({
  runId: Annotation<string>(),
  source: Annotation<Ref>(),
  maxIterations: Annotation<number>(),
  reproduction: Annotation<Ref>(),
  diagnosis: Annotation<Ref>(),
  candidate: Annotation<Ref>(),
  iteration: Annotation<number>(),
  outcome: Annotation<BugTriageOutcome>(),
});
type State = typeof State.State;

function ref(value: Ref): Ref {
  if (typeof value !== 'string' || !value.length)
    throw new Error('Missing immutable artifact reference');
  return value;
}
function compactError(): never {
  throw new Error('Invalid bug-triage review decision');
}

/** Nodes are native LangGraph; the injected execution port owns effects, not routing. */
export function createBugTriageGraph(ops: BugTriageOperations, checkpointer: BaseCheckpointSaver) {
  return bugTriageDefinition(() => ops).compile({ checkpointer });
}

export function previewBugTriage() {
  return bugTriageDefinition(() => {
    throw new Error('A preview has no repair executor');
  })
    .compile()
    .getGraphAsync();
}

function bugTriageDefinition(operations: () => BugTriageOperations) {
  const step = stepMetadata<typeof State.State>();
  return new StateGraph(State)
    .addNode(
      'reproduce',
      traceNode('reproduce', async (state: State) => {
        if (
          !state.runId ||
          !Number.isSafeInteger(state.maxIterations) ||
          state.maxIterations < 1 ||
          state.maxIterations > 64
        )
          throw new Error('Invalid bug-triage run or budget');
        const reproduction = ref(
          await operations().reproduce({
            key: repairKey(state, 'reproduce'),
            source: ref(state.source),
          }),
        );
        return { reproduction, iteration: 0 };
      }),
      step({ worker: 'reproduce' }, ['source', 'maxIterations'], ['reproduction', 'iteration']),
    )
    .addNode(
      'diagnose',
      traceNode('diagnose', async (state: State, span) => {
        try {
          const diagnosis = ref(
            await operations().diagnose({
              key: repairKey(state, 'diagnose'),
              reproduction: ref(state.reproduction),
            }),
          );
          return { diagnosis };
        } catch (error) {
          if (error instanceof ExecutionDeclined) {
            span.setAttribute('adf.outcome', 'approval_rejected');
            return { outcome: 'rejected' as const };
          }
          throw error;
        }
      }),
      step({ worker: 'diagnose' }, ['reproduction'], ['diagnosis', 'outcome']),
    )
    .addNode(
      'review',
      traceNode('review', (state: State, span) => {
        const request = { id: repairKey(state, 'review'), diagnosis: ref(state.diagnosis) };
        const value: unknown = interrupt(request);
        if (
          !value ||
          typeof value !== 'object' ||
          !('id' in value) ||
          !('diagnosis' in value) ||
          !('decision' in value) ||
          value.id !== request.id ||
          value.diagnosis !== request.diagnosis
        )
          return compactError();
        if (value.decision === 'reject') {
          span.setAttribute('adf.outcome', 'approval_rejected');
          return { outcome: 'rejected' as const };
        }
        if (value.decision === 'abort') return { outcome: 'aborted' as const };
        if (value.decision !== 'approve') return compactError();
        return {};
      }),
      step('interrupt', ['diagnosis'], ['outcome']),
    )
    .addNode(
      'fix',
      traceNode('fix', async (state: State, span) => {
        const iteration = state.iteration + 1;
        if (iteration > state.maxIterations) throw new Error('Bug-triage fix exceeds budget');
        try {
          const candidate = ref(
            await operations().fix({
              key: repairKey(state, 'fix', iteration),
              iteration,
              diagnosis: ref(state.diagnosis),
              reproduction: ref(state.reproduction),
              ...(iteration > 1 ? { previous: ref(state.candidate) } : {}),
            }),
          );
          return { candidate, iteration };
        } catch (error) {
          if (error instanceof ExecutionDeclined) {
            span.setAttribute('adf.outcome', 'approval_rejected');
            return { outcome: 'rejected' as const };
          }
          throw error;
        }
      }),
      step(
        { worker: 'fix' },
        ['diagnosis', 'reproduction', 'candidate', 'iteration', 'maxIterations'],
        ['candidate', 'iteration', 'outcome'],
      ),
    )
    .addNode(
      'verify',
      traceNode('verify', async (state: State, span) => {
        const decision = await operations().verify({
          key: repairKey(state, 'verify', state.iteration),
          candidate: ref(state.candidate),
          diagnosis: ref(state.diagnosis),
          iteration: state.iteration,
        });
        if (decision === 'pass') return { outcome: 'verified' as const };
        if (decision === 'abort') return { outcome: 'aborted' as const };
        if (decision !== 'reject') throw new Error('Invalid bug-triage verification decision');
        span.setAttribute('adf.outcome', 'validation_rejected');
        return state.iteration >= state.maxIterations
          ? { outcome: 'budget_exhausted' as const }
          : {};
      }),
      step(
        { worker: 'verify' },
        ['candidate', 'diagnosis', 'iteration', 'maxIterations'],
        ['outcome'],
      ),
    )
    .addEdge(START, 'reproduce')
    .addEdge('reproduce', 'diagnose')
    .addConditionalEdges(
      'diagnose',
      state => (state.outcome ? 'diagnosis_declined' : 'diagnosis_ready'),
      { diagnosis_declined: END, diagnosis_ready: 'review' },
    )
    .addConditionalEdges('review', state => (state.outcome ? 'review_stopped' : 'approved'), {
      review_stopped: END,
      approved: 'fix',
    })
    .addConditionalEdges('fix', state => (state.outcome ? 'fix_declined' : 'candidate_ready'), {
      fix_declined: END,
      candidate_ready: 'verify',
    })
    .addConditionalEdges('verify', state => (state.outcome ? 'repair_finished' : 'retry_fix'), {
      repair_finished: END,
      retry_fix: 'fix',
    });
}

/** Expose only terminal deliverables; failed verification may still export the last candidate. */
export function bugTriageResult(
  state: Pick<State, 'outcome'> & Partial<Pick<State, 'candidate'>>,
): { readonly outcome: BugTriageOutcome; readonly candidate?: Ref } {
  if (state.outcome === 'verified' || state.outcome === 'budget_exhausted') {
    return { outcome: state.outcome, candidate: ref(state.candidate ?? '') };
  }
  return { outcome: state.outcome };
}
