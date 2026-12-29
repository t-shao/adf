import { captureEvaluation, } from '../../packages/experiment/dist/index.js';
import { verifyEvalManifest, evaluationRunner, samePointer } from '../../packages/runtime/dist/host/index.js';
function output(receipt, port) {
    const artifact = Object.hasOwn(receipt.outputs, port) ? receipt.outputs[port] : undefined;
    if (!artifact || artifact.producerAttemptId !== receipt.attemptId) {
        throw new Error(`Task worker output does not match committed attempt: ${port}`);
    }
    return artifact;
}
function assertEvalSpec(blobs, spec, evaluator) {
    if (evaluator.runner.id !== evaluationRunner.id || evaluator.runner.version !== evaluationRunner.version || evaluator.config.evalSpecDigest !== spec.evalSpecDigest) {
        throw new Error('Evaluator does not match the pinned EvalSpec');
    }
    const manifest = verifyEvalManifest(blobs, spec.evalSpecDigest);
    if (manifest.metric !== spec.metric || manifest.direction !== spec.direction) {
        throw new Error('Evaluation objective does not match the pinned EvalSpec');
    }
}
/** Reusable normal-run operation. No baseline, optimizer or gate is required. */
function createEvaluation(worker, blobs, node, memory) {
    return async ({ spec, operationKey, candidate }) => {
        assertEvalSpec(blobs, spec, node);
        const { candidatePort, reportOutputPort, passOutcome, failOutcome } = node.config;
        if (typeof candidatePort !== 'string' || typeof reportOutputPort !== 'string')
            throw new Error('Missing evaluator ports');
        const artifact = await worker.resolveArtifact(candidate.ref);
        if (!samePointer(artifact, candidate.ref) || artifact.producerAttemptId !== candidate.attemptId)
            throw new Error('Evaluation candidate has a different producer');
        if (memory) {
            if (candidate.memoryDigest !== memory.manifest.snapshots.generate) {
                throw new Error('Evaluation candidate has a different memory snapshot');
            }
            memory.assertOutput('generate', artifact);
        }
        const receipt = await worker.executeStep({
            key: operationKey,
            role: 'evaluate',
            node,
            inputs: { [candidatePort]: artifact },
        });
        const report = output(receipt, reportOutputPort);
        const evidence = captureEvaluation(candidate, spec.evalSpecDigest, {
            attemptId: receipt.attemptId,
            evaluator: { ...node.runner, envelopeDigest: receipt.envelopeDigest },
        }, report);
        if (receipt.outcome !== (evidence.hardPassed ? passOutcome : failOutcome))
            throw new Error('Evaluation outcome mismatch');
    return evidence;
    };
}
export function compilerOptWorkerOperations(worker, blobs, nodes, options = {}) {
    const baselinePort = options.baselinePort ?? 'baseline';
    const { memory } = options;
    if (memory && !memory.readOnly) throw new Error('Expected read-only experiment memory');
    const evaluate = createEvaluation(worker, blobs, nodes.evaluate, memory);
    const memoryDigest = memory?.manifest.snapshots.generate;
    if (memory && (!memoryDigest || !nodes.generate.config.memory)) {
        throw new Error('Compiler memory requires an approved generator snapshot');
    }
    async function resolve(pointer) {
        const artifact = await worker.resolveArtifact(pointer);
        if (!samePointer(artifact, pointer)) {
            throw new Error('Compiler input resolved to a different artifact');
        }
        return artifact;
    }
    return {
        ...(memory && memoryDigest
            ? { memory: { digest: memoryDigest, readOnly: memory.readOnly } }
            : {}),
        prepare: async ({ operationKey, spec }) => {
            assertEvalSpec(blobs, spec, nodes.evaluate);
            const receipt = await worker.executeStep({
                key: operationKey,
                role: 'prepare_baseline',
                node: nodes.prepareBaseline,
                inputs: { source: await resolve(spec.source) },
            });
            return output(receipt, 'baseline');
        },
        generate: async ({ operationKey, baseline, incumbent }) => {
            const request = {
                key: operationKey,
                role: 'generate',
                node: nodes.generate,
                inputs: {
                    [baselinePort]: await resolve(baseline),
                    ...(incumbent ? { incumbent: await resolve(incumbent) } : {}),
                },
            };
            const receipt = await worker.executeStep(memory ? memory.bind(request) : request);
            const ref = output(receipt, 'candidate');
            memory?.assertOutput('generate', ref);
            return {
                ref,
                attemptId: receipt.attemptId,
                envelopeDigest: receipt.envelopeDigest,
                ...(memoryDigest ? { memoryDigest } : {}),
            };
        },
        evaluate,
        consume: async ({ operationKey, winner }) => output(await worker.executeStep({
            key: operationKey,
            role: 'consume_winner',
            node: nodes.consumeWinner,
            inputs: { best: await resolve(winner.candidate.ref) },
        }), 'consumed'),
    };
}

