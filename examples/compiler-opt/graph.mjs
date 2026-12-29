import { assertAttribution, } from '../../packages/experiment/dist/index.js';
import { ExecutionDeclined, traceNode, stepMetadata } from '../../packages/runtime/dist/host/index.js';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../packages/cli/package.json', import.meta.url));
const { Annotation, START, END, StateGraph } = require('@langchain/langgraph');
const State = Annotation.Root({
    spec: Annotation(),
rounds: Annotation(),
    baseline: Annotation(),
    iteration: Annotation(),
    candidate: Annotation(),
    evaluation: Annotation(),
    incumbent: Annotation(),
    consumed: Annotation(),
    experimentSourceCheckpoint: Annotation(),
    endReason: Annotation(),
});
function operation(spec, role, iteration) {
    return { spec, operationKey: compilerKey(spec.runId, role, iteration) };
}
function atLeast(spec, score, threshold) {
    return spec.direction === 'maximize' ? score >= threshold : score <= threshold;
}
export function selectCandidate(spec, candidate, evaluation, incumbent) {
    const score = Object.hasOwn(evaluation.metrics, spec.metric)
        ? evaluation.metrics[spec.metric]
        : undefined;
    const eligible = evaluation.hardPassed === true && score !== undefined && Number.isFinite(score);
    const best = eligible && (!incumbent || (score !== incumbent.score && atLeast(spec, score, incumbent.score)))
        ? { candidate, evaluation, score }
        : incumbent;
    return { score, eligible, best };
}
export function createCompilerOptGraph(executor, checkpointer, options = {}) {
    return compilerDefinition(() => executor).compile({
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
export function compilerDefinition(operations) {
    const step = stepMetadata();
    return new StateGraph(State)
        .addNode('prepare', traceNode('prepare', async ({ spec }) => {
        if (!spec.runId ||
            !spec.metric ||
            !/^[a-f0-9]{64}$/.test(spec.evalSpecDigest) ||
            !Number.isSafeInteger(spec.maxIterations) ||
            spec.maxIterations < 1 ||
            (spec.direction !== 'minimize' && spec.direction !== 'maximize') ||
            (spec.routerThreshold !== undefined && !Number.isFinite(spec.routerThreshold))) {
            throw new Error('Invalid compiler optimization specification');
        }
        return {
            baseline: await operations().prepare(operation(spec, 'prepare', 0)),
            iteration: 0, rounds: [],
            incumbent: null,
            endReason: null,
        };
    }), step({ worker: 'prepare' }, ['spec'], ['baseline', 'iteration', 'incumbent', 'endReason']))
        .addNode('generate', traceNode('generate', async ({ spec, iteration, baseline, incumbent }, span) => {
        const nextIteration = iteration + 1;
        try {
            const candidate = await operations().generate({
                ...operation(spec, 'generate', nextIteration),
                iteration: nextIteration,
                baseline,
                ...(incumbent ? { incumbent: incumbent.candidate.ref } : {}),
            });
            return { candidate, iteration: nextIteration };
        }
        catch (error) {
            if (error instanceof ExecutionDeclined) {
                span.setAttribute('adf.outcome', 'approval_rejected');
                return { endReason: 'rejected' };
            }
            throw error;
        }
    }), step({ worker: 'generate' }, ['spec', 'baseline', 'incumbent', 'iteration'], ['candidate', 'iteration', 'endReason']))
        .addNode('evaluate', traceNode('evaluate', async ({ spec, iteration, candidate }, span) => {
        const evaluation = await operations().evaluate({
            ...operation(spec, 'evaluate', iteration),
            iteration,
            candidate,
        });
        assertAttribution(candidate, evaluation, spec.evalSpecDigest);
        span.setAttribute('adf.outcome', evaluation.hardPassed ? 'passed' : 'hard_gate_failed');
        return { evaluation };
    }), step({ worker: 'evaluate' }, ['spec', 'candidate', 'iteration'], ['evaluation']))
        .addNode('select', traceNode('select', ({ spec, iteration, candidate, evaluation, incumbent, rounds = [] }) => {
        const { score, eligible, best } = selectCandidate(spec, candidate, evaluation, incumbent);
        const history = [...rounds, { iteration, candidate, evaluation }];
        if (eligible &&
            score !== undefined &&
            spec.routerThreshold !== undefined &&
            atLeast(spec, score, spec.routerThreshold)) {
            return { rounds: history, incumbent: best, endReason: 'target_met' };
        }
        if (iteration === spec.maxIterations) {
            return {
                rounds: history, incumbent: best,
                endReason: best ? 'budget_exhausted' : 'no_valid_candidate',
            };
        }
        return { rounds: history, incumbent: best };
    }), step('state', ['spec', 'candidate', 'evaluation', 'incumbent', 'iteration'], ['incumbent', 'endReason', 'rounds']))
        .addNode('consume', traceNode('consume', async ({ spec, iteration, incumbent }) => {
        if (!incumbent)
            throw new Error('Compiler optimization has no winner');
        const consumed = await operations().consume({
            ...operation(spec, 'consume', iteration),
            winner: incumbent,
        });
        if (consumed.digest !== incumbent.candidate.ref.digest)
            throw new Error('Consumed compiler winner mismatch');
        return { consumed };
    }), step({ worker: 'consume' }, ['spec', 'incumbent', 'iteration'], ['consumed']))
        .addEdge(START, 'prepare')
        .addEdge('prepare', 'generate')
        .addConditionalEdges('generate', ({ endReason }) => (endReason ? 'generation_declined' : 'candidate_ready'), { generation_declined: END, candidate_ready: 'evaluate' })
        .addEdge('evaluate', 'select')
        .addConditionalEdges('select', ({ endReason }) => {
        if (endReason === 'no_valid_candidate')
            return 'no_winner';
        return endReason === null ? 'next_round' : 'deliver_winner';
    }, { no_winner: END, next_round: 'generate', deliver_winner: 'consume' })
        .addEdge('consume', END);
}

/** Stable operation keys shared by graph execution and evidence lookup. */
export function compilerKey(runId, role, iteration) {
    return JSON.stringify([runId, 'compiler-opt/v1', role, iteration]);
}
