import { canonicalJson, computeGraphDigest, type GraphDef, type LoopNode } from '@adf/kernel';
import type { TemplateAssets } from './assets.js';
import { type Config, choice, finiteNumber, object, string, strings } from './validation.js';
import { bundle, copyNode, edge, file, generatorNode, report, requiredFile } from './workflow.js';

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

function compilerBody(
  config: Config,
  assets: TemplateAssets,
  evalSpec: ReturnType<typeof evaluation>,
): GraphDef {
  const threshold =
    config.routerThreshold === undefined
      ? undefined
      : finiteNumber(config.routerThreshold, 'routerThreshold');
  const outputs = { candidate: file, report };
  return {
    id: 'optimization',
    version: 1,
    entryNodeId: 'generate',
    inputs: { baseline: requiredFile, incumbent: { ...file, required: false } },
    nodes: {
      generate: generatorNode(config.generator, 'generate', 'baseline', 'candidate', assets, {
        incumbent: { ...file, required: false },
      }),
      evaluate: {
        kind: 'exec',
        runner: { id: 'shell-evaluator', version: 1 },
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
      },
      ...(threshold === undefined
        ? {}
        : {
            route: {
              kind: 'exec' as const,
              runner: { id: 'builtin:router', version: 1 },
              inputs: { report: { ...report, required: true } },
              outputs: {},
              outcomes: ['target', 'again'],
              config: {
                source: { kind: 'eval_metric', port: 'report', metric: evalSpec.manifest.metric },
                rules: [
                  {
                    outcome: 'target',
                    op: evalSpec.manifest.direction === 'maximize' ? 'gte' : 'lte',
                    value: threshold,
                  },
                ],
                defaultOutcome: 'again',
                onMissing: { outcome: 'again' },
              },
            },
          }),
    },
    edges: [
      edge('generate', 'ok', 'evaluate'),
      edge('evaluate', 'reject', 'again', true),
      ...(threshold === undefined
        ? [edge('evaluate', 'pass', 'again', true)]
        : [
            edge('evaluate', 'pass', 'route'),
            edge('route', 'target', 'target', true),
            edge('route', 'again', 'again', true),
          ]),
    ],
    outcomes: { again: { outputs }, ...(threshold === undefined ? {} : { target: { outputs } }) },
  };
}

export function compilerOpt(config: Config, assets: TemplateAssets, maxIterations: number) {
  const evalSpec = evaluation(config.evalSpec, assets);
  const body = compilerBody(config, assets, evalSpec);
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: { baseline: 'baseline' },
    carry: {},
    budget: { maxIterations },
    continueOutcomes: ['again'],
    stopOutcomes: config.routerThreshold === undefined ? [] : ['target'],
    selection: {
      kind: 'best_evaluated',
      candidateBodyPort: 'candidate',
      reportBodyPort: 'report',
      evalSpecDigest: evalSpec.digest,
      objectiveMetric: evalSpec.manifest.metric,
      direction: evalSpec.manifest.direction,
      bestCandidateParentPort: 'best',
      bestReportParentPort: 'bestReport',
      injectIncumbentCandidatePort: 'incumbent',
    },
  };
  const root: GraphDef = {
    id: 'compiler-opt',
    version: 1,
    entryNodeId: 'prepare_baseline',
    inputs: { source: requiredFile },
    nodes: {
      prepare_baseline: copyNode('source', 'baseline'),
      search: loop,
      consume_winner: copyNode('best', 'consumed'),
    },
    edges: [
      edge('prepare_baseline', 'ok', 'search'),
      edge('search', 'completed_with_incumbent', 'consume_winner'),
      edge('search', 'target_met', 'consume_winner'),
      edge('search', 'no_valid_candidate', 'no_valid_candidate', true),
      edge('consume_winner', 'ok', 'done', true),
    ],
    outcomes: {
      done: { outputs: { best: file, bestReport: report, consumed: file } },
      no_valid_candidate: { outputs: {} },
    },
  };
  return bundle(root, body);
}
