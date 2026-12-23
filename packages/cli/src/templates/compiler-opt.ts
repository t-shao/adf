import { canonicalJson, type ExecStepNode } from '@adf/kernel';
import { evaluationRunner } from '@adf/runtime/host';
import type { TemplateAssets } from './assets.js';
import { type Config, choice, finiteNumber, object, string, strings } from './validation.js';
import { copyNode, file, generatorNode, report, requiredFile } from './workflow.js';

function evaluation(raw: unknown, assets: TemplateAssets) {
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
export function compilerOptExecution(config: Config, assets: TemplateAssets) {
  const evalSpec = evaluation(config.evalSpec, assets);
  const threshold =
    config.routerThreshold === undefined
      ? undefined
      : finiteNumber(config.routerThreshold, 'routerThreshold');
  const evaluate: ExecStepNode = {
    kind: 'exec' as const,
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
