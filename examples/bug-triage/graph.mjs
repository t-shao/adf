import { ExecutionDeclined, traceNode, stepMetadata } from '../../packages/runtime/dist/host/index.js';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../packages/cli/package.json', import.meta.url));
const { Annotation, START, END, StateGraph, interrupt } = require('@langchain/langgraph');
const State = Annotation.Root({
    runId: Annotation(),
    source: Annotation(),
rounds: Annotation(),
    maxIterations: Annotation(),
    reproduction: Annotation(),
    diagnosis: Annotation(),
    candidate: Annotation(),
    iteration: Annotation(),
    outcome: Annotation(),
});
function ref(value) {
    if (!value)
        throw new Error('Missing immutable artifact reference');
    return value;
}
function compactError() {
    throw new Error('Invalid bug-triage review decision');
}
/** Nodes are native LangGraph; the injected execution port owns effects, not routing. */
export function createBugTriageGraph(ops, checkpointer) {
    return bugTriageDefinition(() => ops).compile({ checkpointer });
}
export function previewBugTriage() {
    return bugTriageDefinition(() => {
        throw new Error('A preview has no repair executor');
    })
        .compile()
        .getGraphAsync();
}
export function bugTriageDefinition(operations) {
    const step = stepMetadata();
    return new StateGraph(State)
        .addNode('reproduce', traceNode('reproduce', async (state) => {
        if (!state.runId ||
            !Number.isSafeInteger(state.maxIterations) ||
            state.maxIterations < 1 ||
            state.maxIterations > 64)
            throw new Error('Invalid bug-triage run or budget');
        const reproduction = ref(await operations().reproduce({
            key: repairKey(state, 'reproduce'),
            source: ref(state.source),
        }));
        return { reproduction, iteration: 0, rounds: [] };
    }), step({ worker: 'reproduce' }, ['source', 'maxIterations'], ['reproduction', 'iteration']))
        .addNode('diagnose', traceNode('diagnose', async (state, span) => {
        try {
            const diagnosis = ref(await operations().diagnose({
                key: repairKey(state, 'diagnose'),
                reproduction: ref(state.reproduction),
            }));
            return { diagnosis };
        }
        catch (error) {
            if (error instanceof ExecutionDeclined) {
                span.setAttribute('adf.outcome', 'approval_rejected');
                return { outcome: 'rejected' };
            }
            throw error;
        }
    }), step({ worker: 'diagnose' }, ['reproduction'], ['diagnosis', 'outcome']))
        .addNode('review', traceNode('review', (state, span) => {
        const request = { id: repairKey(state, 'review'), diagnosis: ref(state.diagnosis) };
        const value = operations().review ? operations().review(request, state) : interrupt(request);
        if (!value ||
            typeof value !== 'object' ||
            !('id' in value) ||
            !('diagnosis' in value) ||
            !('decision' in value) ||
            value.id !== request.id ||
            value.diagnosis !== request.diagnosis)
            return compactError();
        if (value.decision === 'reject') {
            span.setAttribute('adf.outcome', 'approval_rejected');
            return { outcome: 'rejected' };
        }
        if (value.decision === 'abort')
            return { outcome: 'aborted' };
        if (value.decision !== 'approve')
            return compactError();
        return {};
    }), step('interrupt', ['diagnosis'], ['outcome']))
        .addNode('fix', traceNode('fix', async (state, span) => {
        const iteration = state.iteration + 1;
        if (iteration > state.maxIterations)
            throw new Error('Bug-triage fix exceeds budget');
        try {
            const candidate = ref(await operations().fix({
                key: repairKey(state, 'fix', iteration),
                iteration,
                diagnosis: ref(state.diagnosis),
                reproduction: ref(state.reproduction),
                ...(iteration > 1 ? { previous: ref(state.candidate) } : {}),
            }));
            return { candidate, iteration };
        }
        catch (error) {
            if (error instanceof ExecutionDeclined) {
                span.setAttribute('adf.outcome', 'approval_rejected');
                return { outcome: 'rejected' };
            }
            throw error;
        }
    }), step({ worker: 'fix' }, ['diagnosis', 'reproduction', 'candidate', 'iteration', 'maxIterations'], ['candidate', 'iteration', 'outcome']))
        .addNode('verify', traceNode('verify', async (state, span) => {
        const decision = await operations().verify({
            key: repairKey(state, 'verify', state.iteration),
            candidate: ref(state.candidate),
            diagnosis: ref(state.diagnosis),
            iteration: state.iteration,
        });
        const rounds = [...state.rounds, { iteration: state.iteration, decision }];
        if (decision === 'pass')
            return { rounds, outcome: 'verified' };
        if (decision === 'abort')
            return { outcome: 'aborted' };
        if (decision !== 'reject')
            throw new Error('Invalid bug-triage verification decision');
        span.setAttribute('adf.outcome', 'validation_rejected');
        return state.iteration >= state.maxIterations
            ? { rounds, outcome: 'budget_exhausted' }
            : { rounds };
    }), step({ worker: 'verify' }, ['candidate', 'diagnosis', 'iteration', 'maxIterations'], ['outcome', 'rounds']))
        .addEdge(START, 'reproduce')
        .addEdge('reproduce', 'diagnose')
        .addConditionalEdges('diagnose', state => (state.outcome ? 'diagnosis_declined' : 'diagnosis_ready'), { diagnosis_declined: END, diagnosis_ready: 'review' })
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
export function bugTriageResult(state) {
    if (state.outcome === 'verified' || state.outcome === 'budget_exhausted') {
        return { outcome: state.outcome, candidate: ref(state.candidate ?? '') };
    }
    return { outcome: state.outcome };
}

export function repairKey(state, stage, iteration = 0) {
    return JSON.stringify(['adf-bug-triage/v1', state.runId, stage, iteration]);
}

