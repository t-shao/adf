import { canonicalJson } from '../../packages/kernel/dist/index.js';
import { evaluationRunner } from '../../packages/runtime/dist/host/index.js';
import { choice, finiteNumber, object, string, strings } from '../../packages/cli/dist/index.js';
import { copyNode, file, generatorNode, report, requiredFile } from '../../packages/cli/dist/index.js';
function evaluation(raw, assets) {
    const config = object(raw, 'evalSpec', [
        'metric',
        'direction',
        'aggregation',
        'verifierExecutable',
        'toolchainVersion',
        'compilerArgs',
        'verifier',
        'testSet',
        'referenceOutput',
    ]);
    const manifest = {
        verifierDigest: assets.input(config.verifier, 'evalSpec.verifier'),
        testSetDigest: assets.input(config.testSet, 'evalSpec.testSet'),
        referenceOutputDigest: assets.input(config.referenceOutput, 'evalSpec.referenceOutput'),
        metric: string(config.metric, 'evalSpec.metric'),
        direction: choice(config.direction, 'evalSpec.direction', ['maximize', 'minimize']),
        aggregation: string(config.aggregation, 'evalSpec.aggregation'),
        compilerArgs: strings(config.compilerArgs, 'evalSpec.compilerArgs'),
        toolchain: {
            version: string(config.toolchainVersion, 'evalSpec.toolchainVersion'),
            verifierExecutable: string(config.verifierExecutable, 'evalSpec.verifierExecutable'),
        },
    };
    return { manifest, digest: assets.text(canonicalJson(manifest)) };
}
/** Exact worker contracts and pinned EvalSpec, without any workflow control flow. */
export function compilerOptExecution(config, assets) {
    const evalSpec = evaluation(config.evalSpec, assets);
    const threshold = config.routerThreshold === undefined
        ? undefined
        : finiteNumber(config.routerThreshold, 'routerThreshold');
    const evaluate = {
        kind: 'exec',
        runner: evaluationRunner,
        inputs: { candidate: requiredFile },
        outputs: { report },
        outcomes: ['pass', 'reject'],
        config: {
            candidatePort: 'candidate',
            reportOutputPort: 'report',
            evalSpecDigest: evalSpec.digest,
            passOutcome: 'pass',
            failOutcome: 'reject',
        },
    };
    return {
        evalSpec,
        threshold,
        prepareBaseline: copyNode('source', 'baseline'),
        consumeWinner: copyNode('best', 'consumed'),
        generate: generatorNode(config.generator, 'generate', 'baseline', 'candidate', assets, {
            incumbent: { ...file, required: false },
        }),
        evaluate,
    };
}


import { verifyEvaluation, captureEvaluation } from '../../packages/experiment/dist/index.js';
import { computeCanonicalDigest as digest } from '../../packages/kernel/dist/index.js';
import { compilerDefinition, compilerKey, selectCandidate } from './graph.mjs';

function objective({ evalSpec, routerThreshold }) {
  const metric = string(evalSpec.metric, 'evalSpec.metric');
  const direction = choice(evalSpec.direction, 'evalSpec.direction', ['minimize', 'maximize']);
  return { metric, direction, ...(routerThreshold !== undefined && { target: finiteNumber(routerThreshold, 'routerThreshold') }) };
}

function operations({ execute, resources }) {
  const run = (role, key, inputs) => execute({ role, key, inputs });
  return {
    async prepare({ operationKey, spec }) {
      return (await run('prepare', operationKey, { source: spec.source })).outputs.baseline;
    },
    async generate({ operationKey, baseline, incumbent }) {
      const receipt = await run('generate', operationKey, { baseline, ...(incumbent && { incumbent }) });
      return { ref: receipt.outputs.candidate, attemptId: receipt.attemptId, envelopeDigest: receipt.envelopeDigest };
    },
    async evaluate({ operationKey, spec, candidate }) {
      const receipt = await run('evaluate', operationKey, { candidate: candidate.ref });
      const report = receipt.outputs.report;
      const evaluation = captureEvaluation(candidate, spec.evalSpecDigest, {
        attemptId: receipt.attemptId,
        evaluator: { ...resources().nodes.evaluate.runner, envelopeDigest: receipt.envelopeDigest },
      }, report);
      if (receipt.outcome !== (evaluation.hardPassed ? 'pass' : 'reject'))
        throw new Error('Evaluation outcome mismatch');
      return evaluation;
    },
    async consume({ operationKey, winner }) {
      return (await run('consume', operationKey, { best: winner.candidate.ref })).outputs.consumed;
    },
  };
}

function roundRef(spec, iteration) {
  return {
    round: iteration,
    baseline: { role: 'prepare', key: compilerKey(spec.runId, 'prepare', 0), port: 'baseline' },
    candidate: { role: 'generate', key: compilerKey(spec.runId, 'generate', iteration), port: 'candidate' },
    verification: { role: 'evaluate', key: compilerKey(spec.runId, 'evaluate', iteration) },
  };
}

function complete(state, { archive, nodes, source, sourceContentDigest, runId, parameters }) {
  const { spec, rounds, endReason, iteration } = state;
  const { metric, direction, target } = objective(parameters);
  if (spec.runId !== runId || spec.source.digest !== source.digest || spec.metric !== metric ||
      spec.direction !== direction || spec.routerThreshold !== target ||
      spec.evalSpecDigest !== nodes.evaluate.config.evalSpecDigest || rounds.length !== iteration)
    throw new Error('Compiler run specification mismatch');
  const prepare = archive.committed(compilerKey(runId, 'prepare', 0), nodes.prepare.runner);
  const baseline = prepare.output('baseline');
  if (!archive.consumed(prepare.attemptId, source, 'source') ||
      baseline.digest !== (sourceContentDigest ?? source.digest) || digest(baseline) !== digest(state.baseline))
    throw new Error('Compiler baseline mismatch');
  const feedback = [];
  let best = null;
  let winner;
  for (const [index, item] of rounds.entries()) {
    if (item.iteration !== index + 1) throw new Error('Invalid round sequence');
    const { candidate, verification } = roundRef(spec, item.iteration);
    const producer = archive.committed(candidate.key, nodes.generate.runner);
    const verifier = archive.committed(verification.key, nodes.evaluate.runner);
    const artifact = producer.output(candidate.port);
    if (!archive.consumed(producer.attemptId, baseline, 'baseline') ||
        (best && !archive.consumed(producer.attemptId, best.candidate.ref, 'incumbent')))
      throw new Error('Compiler generator input mismatch');
    if (item.candidate.attemptId !== producer.attemptId || item.candidate.envelopeDigest !== producer.envelopeDigest ||
        digest(artifact) !== digest(item.candidate.ref) || item.evaluation.attemptId !== verifier.attemptId ||
        item.evaluation.evaluator.envelopeDigest !== verifier.envelopeDigest)
      throw new Error('Compiler round receipt mismatch');
    const report = archive.verifiedReport(producer.ref(candidate.port), verifier.attemptId, 'candidate');
    verifyEvaluation(item.candidate, item.evaluation, spec.evalSpecDigest, report);
    const selection = selectCandidate(spec, item.candidate, item.evaluation, best);
    if (selection.best !== best) winner = { candidate, verification, report };
    best = selection.best;
    if (nodes.generate.config.memory) {
      const verdict = item.evaluation.hardPassed ? 'passed' : 'rejected';
      const summary = `Candidate ${artifact.digest.slice(0, 12)} ${verdict}.`;
      const { metrics } = report.evalReport;
      const value = Object.hasOwn(metrics, metric) ? metrics[metric] : undefined;
      const measurement = Number.isFinite(value) ? ` Objective ${metric}=${value} (${direction}).` : '';
      const previousFact = `${summary} EvalSpec ${spec.evalSpecDigest}, generator envelope ${producer.envelopeDigest}.`;
      feedback.push({ candidate, verification, summary, fact: previousFact + measurement,
        ...(measurement && { previousFact }) });
    }
  }
  if (digest(best) !== digest(state.incumbent)) throw new Error('Compiler selection mismatch');
  if (endReason === 'rejected') return { status: 'rejected', feedback };
  if (!best && endReason === 'no_valid_candidate') return { status: 'no_valid_candidate', feedback };
  if (!winner || !['target_met', 'budget_exhausted'].includes(endReason))
    throw new Error('Missing verified compiler winner');
  const consumed = { role: 'consume', key: compilerKey(runId, 'consume', iteration), port: 'consumed' };
  const delivery = archive.committed(consumed.key, nodes.consume.runner);
  if (delivery.output('consumed').digest !== best.candidate.ref.digest ||
      !archive.consumed(delivery.attemptId, best.candidate.ref, 'best'))
    throw new Error('Consumed compiler winner mismatch');
  return {
    status: 'verified', feedback, metrics: winner.report.evalReport.metrics,
    outputs: [consumed, { ...winner.candidate, kind: 'candidate' }, { ...winner.verification, port: 'report', kind: 'report' }],
  };
}

export const compilerOptWorkflow = {
  id: 'compiler-opt', revision: 'v1', title: '程序优化',
  nodeLabels: { prepare: '准备基线', generate: '生成方案', evaluate: '评测方案', select: '选择最优', consume: '交付结果' },
  publicRoutes: ['generation_declined', 'candidate_ready', 'no_winner', 'next_round', 'deliver_winner'],
  objective,
  bind(parameters, assets) {
    const { prepareBaseline, generate, evaluate, consumeWinner } =
      compilerOptExecution(object(parameters, 'parameters', ['generator', 'evalSpec', 'routerThreshold']), assets);
    return { prepare: prepareBaseline, generate, evaluate, consume: consumeWinner };
  },
  evaluation(parameters, nodes) {
    return { roles: ['prepare', 'evaluate', 'consume'], conditions: { evalSpecDigest: nodes.evaluate.config.evalSpecDigest, threshold: parameters.routerThreshold ?? null } };
  },
  initial({ runId, source, maxIterations, parameters, nodes }) {
    const { metric, direction, target } = objective(parameters);
    return { spec: { runId, source, maxIterations, metric, direction,
      evalSpecDigest: nodes.evaluate.config.evalSpecDigest, ...(target !== undefined && { routerThreshold: target }) } };
  },
  graph(port) {
    const adapter = operations(port);
    return compilerDefinition(() => adapter);
  },
  complete,
  evidence({ spec, rounds, iteration, incumbent, consumed, endReason }, { nodes }) {
    if (!rounds?.length || rounds.length !== iteration || consumed || endReason === 'rejected') return;
    const last = rounds.at(-1);
    const ref = roundRef(spec, iteration);
    return {
      ...ref, ...(nodes.generate.outputs.strategy && { strategy: { ...ref.candidate, port: 'strategy' } }), selected: incumbent?.candidate.attemptId === last.candidate.attemptId,
    };
  },
  trend({ rounds, spec, incumbent }) {
    if (!rounds?.length) return;
    const { metric, direction, routerThreshold } = spec;
    return {
      metrics: [{ key: metric, label: metric, node: 'evaluate', direction,
        ...(routerThreshold !== undefined && { target: routerThreshold }) }],
      points: rounds.map(({ iteration, evaluation, candidate }) => ({
        round: iteration,
        metrics: { [metric]: evaluation.hardPassed ? evaluation.metrics[metric] ?? null : null },
        selected: incumbent?.candidate.attemptId === candidate.attemptId,
      })),
    };
  },
};
