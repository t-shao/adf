import {
  computeGraphDigest,
  type ExecStepNode,
  type LoopNode,
  type WorkflowBundle,
} from '@adf/kernel';
import { bundle, edge, graph } from '../../../../fixtures/templates/kernel.js';
import { router } from './workflow.js';

export const candidatePort = { kind: 'file' } as const;
export const reportPort = { kind: 'eval-report' } as const;

export function workflow(
  digest: string,
  score: number,
  maxIterations = 2,
  executable = process.execPath,
): WorkflowBundle {
  const generator: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    activationMode: 'explicit',
    inputs: {},
    outputs: { candidate: candidatePort },
    outcomes: ['ok'],
    config: {
      executable,
      args: ['-e', `require('node:fs').writeFileSync('candidate', '${score}')`],
      outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate' } },
      successOutcome: 'ok',
    },
  };
  const evaluator: ExecStepNode = {
    kind: 'exec',
    runner: { id: 'shell-evaluator', version: 1 },
    inputs: { candidate: { ...candidatePort, required: true } },
    outputs: { report: reportPort },
    outcomes: ['ok'],
    config: {
      candidatePort: 'candidate',
      reportOutputPort: 'report',
      evalSpecDigest: digest,
      passOutcome: 'ok',
      failOutcome: 'ok',
    },
  };
  const body = graph(
    'body',
    { pre: router(undefined, 'auto'), G: generator, E: evaluator },
    [
      edge('pre', 'pass', 'G'),
      edge('pre', 'reject', 'G'),
      edge('G', 'ok', 'E'),
      edge('E', 'ok', 'again', true),
    ],
    { again: { outputs: { candidate: candidatePort, report: reportPort } } },
  );
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: {},
    carry: {},
    budget: { maxIterations },
    continueOutcomes: ['again'],
    stopOutcomes: [],
    selection: {
      kind: 'best_evaluated',
      candidateBodyPort: 'candidate',
      reportBodyPort: 'report',
      evalSpecDigest: digest,
      objectiveMetric: 'score',
      direction: 'maximize',
      bestCandidateParentPort: 'best',
      bestReportParentPort: 'bestReport',
    },
  };
  return bundle(
    graph(
      'root',
      { search: loop },
      [
        edge('search', 'completed_with_incumbent', 'done', true),
        edge('search', 'target_met', 'done', true),
        edge('search', 'no_valid_candidate', 'bad', true),
      ],
      { done: { outputs: { best: candidatePort, bestReport: reportPort } }, bad: { outputs: {} } },
    ),
    body,
  );
}

export function preLoopWorkflow(
  manifest: string,
  score: number,
  maxIterations = 1,
  executable = process.execPath,
): WorkflowBundle {
  const original = workflow(manifest, score, maxIterations, executable);
  const root = original.graphs[original.entry]!;
  const search = root.nodes.search as LoopNode;
  const body = original.graphs[search.bodyGraphDigest]!;
  return bundle(
    {
      ...root,
      entryNodeId: 'prepare_baseline',
      nodes: {
        prepare_baseline: router(undefined, 'auto'),
        ...root.nodes,
        consume_winner: router(undefined, 'auto'),
      },
      edges: [
        edge('prepare_baseline', 'pass', 'search'),
        edge('prepare_baseline', 'reject', 'search'),
        ...root.edges.map(route =>
          route.to.kind === 'graph_outcome' && route.to.outcome === 'done'
            ? { ...route, to: { kind: 'node' as const, nodeId: 'consume_winner' } }
            : route,
        ),
        edge('consume_winner', 'pass', 'done', true),
        edge('consume_winner', 'reject', 'done', true),
      ],
    },
    body,
  );
}
