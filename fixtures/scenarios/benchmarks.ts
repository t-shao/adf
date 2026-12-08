import type {
  BestEvaluatedSelection,
  CallNode,
  GraphDef,
  LoopNode,
  NodeDef,
} from '../../packages/kernel/src/index.js';
import { computeGraphDigest } from '../../packages/kernel/src/index.js';
import {
  artifact,
  bundle,
  edge,
  exec,
  graph,
  report,
  reportPort,
  textPort,
} from '../templates/kernel.js';

export function searchTemplate(
  options: {
    budget?: number;
    baseline?: boolean;
    router?: boolean;
    threshold?: number;
    scope?: string;
    stop?: boolean;
    explicit?: boolean;
    changeRouter?: boolean;
    changeGenerator?: boolean;
    changeSelection?: boolean;
    prepare?: boolean;
  } = {},
) {
  const bodyOutputs = { candidate: textPort, report: reportPort };
  const generator = exec(
    { candidate: textPort },
    {
      inputs: { incumbent: { ...textPort, required: false } },
      config: options.changeGenerator
        ? {
            promptRef: { id: 'edited', version: 2, digest: 'prompt-v2', kind: 'prompt' },
            memories: [{ id: 'new', version: 1, digest: 'memory-v1', kind: 'memory' }],
          }
        : {},
    },
  );
  const evaluator = exec(
    { report: reportPort },
    {
      inputs: { candidate: { ...textPort, required: true } },
      ...(options.scope ? { writeScope: options.scope } : {}),
      outcomes: options.stop && !options.router ? ['ok', 'stop'] : ['ok'],
    },
  );
  const router = exec(
    {},
    {
      runner: { id: 'builtin:router', version: 1 },
      config: { changed: options.changeRouter ?? false },
      outcomes: options.stop ? ['ok', 'stop'] : ['ok'],
    },
  );
  const nodes: Record<string, NodeDef> = {
    G: generator,
    E: evaluator,
    ...(options.router ? { C: router } : {}),
  };
  const edges = [
    edge('G', 'ok', 'E'),
    edge('E', 'ok', options.router ? 'C' : 'again', !options.router),
  ];
  if (options.router) {
    edges.push(edge('C', 'ok', 'again', true));
    if (options.stop) {
      edges.push(edge('C', 'stop', 'stop', true));
    }
  } else if (options.stop) {
    edges.push(edge('E', 'stop', 'stop', true));
  }
  const body = graph(
    'search-body',
    nodes,
    edges,
    {
      again: { outputs: bodyOutputs },
      ...(options.stop ? { stop: { outputs: bodyOutputs } } : {}),
    },
    {
      incumbent: { ...textPort, required: false },
      incumbentReport: { ...reportPort, required: false },
    },
  );
  const baseline = options.baseline ?? false;
  const selection: BestEvaluatedSelection = {
    kind: 'best_evaluated',
    candidateBodyPort: 'candidate',
    reportBodyPort: 'report',
    evalSpecDigest: options.changeSelection ? 'different-eval' : 'fixed-eval',
    objectiveMetric: 'score',
    direction: 'maximize',
    bestCandidateParentPort: 'best',
    bestReportParentPort: 'bestReport',
    injectIncumbentCandidatePort: 'incumbent',
    injectIncumbentReportPort: 'incumbentReport',
    ...(baseline
      ? { baselineCandidateParentPort: 'baseline', baselineReportParentPort: 'baselineReport' }
      : {}),
    ...(options.threshold !== undefined ? { targetThreshold: options.threshold } : {}),
  };
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: {},
    carry: {},
    budget: { maxIterations: options.budget ?? 4 },
    continueOutcomes: ['again'],
    stopOutcomes: options.stop ? ['stop'] : [],
    selection,
    ...(options.explicit ? { activationMode: 'explicit' } : {}),
  };
  const prepare = options.prepare ?? false;
  const root = graph(
    'search-root',
    {
      ...(prepare ? { prepare: exec({ baseline: textPort, baselineReport: reportPort }) } : {}),
      search: loop,
      ...(prepare
        ? {
            consume: exec(
              {},
              {
                inputs: {
                  best: { ...textPort, required: true },
                  bestReport: { ...reportPort, required: true },
                },
              },
            ),
          }
        : {}),
    },
    [
      ...(prepare ? [edge('prepare', 'ok', 'search')] : []),
      edge('search', 'target_met', prepare ? 'consume' : 'target_met', !prepare),
      edge(
        'search',
        'completed_with_incumbent',
        prepare ? 'consume' : 'completed_with_incumbent',
        !prepare,
      ),
      edge('search', 'no_valid_candidate', 'no_valid_candidate', true),
      ...(prepare ? [edge('consume', 'ok', 'completed_with_incumbent', true)] : []),
    ],
    {
      target_met: { outputs: { best: textPort, bestReport: reportPort } },
      completed_with_incumbent: { outputs: { best: textPort, bestReport: reportPort } },
      no_valid_candidate: { outputs: {} },
    },
    baseline && !prepare ? { baseline: textPort, baselineReport: reportPort } : {},
  );
  const base = artifact('baseline');
  const baseReport = report('baseline-report', base, null, null, 2);
  return {
    root,
    body,
    bundle: bundle(root, body),
    baseline: base,
    baselineReport: baseReport,
    entryArtifacts: baseline && !prepare ? { baseline: base, baselineReport: baseReport } : {},
  };
}

export function sddTemplate(budget = 2, scope = 'repo') {
  const inner = graph(
    'inner',
    {
      implement: exec(
        { impl: textPort },
        {
          writeScope: scope,
          inputs: {
            feedback: { ...textPort, required: false },
            design: { ...textPort, required: true },
            repair: { ...textPort, required: false },
          },
        },
      ),
      verify: exec(
        { repair: textPort },
        { inputs: { impl: { ...textPort, required: true } }, outcomes: ['fail', 'pass'] },
      ),
    },
    [
      edge('implement', 'ok', 'verify'),
      edge('verify', 'fail', 'again', true),
      edge('verify', 'pass', 'done', true),
    ],
    { again: { outputs: { repair: textPort } }, done: { outputs: { impl: textPort } } },
    {
      feedback: { ...textPort, required: false },
      design: textPort,
      repair: { ...textPort, required: false },
    },
  );
  const innerLoop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(inner),
    inputMap: { feedback: 'feedback', design: 'design' },
    carry: { repair: { fromBodyOutputPort: 'repair' } },
    budget: { maxIterations: 2 },
    continueOutcomes: ['again'],
    stopOutcomes: ['done'],
    selection: {
      kind: 'last_or_early_exit',
      outputMaps: { done: { impl: 'impl' }, budget_exhausted: {} },
    },
  };
  const outer = graph(
    'outer',
    {
      design: exec({ design: textPort }, { inputs: { feedback: { ...textPort, required: true } } }),
      review: {
        kind: 'gate',
        inputs: { design: { ...textPort, required: true } },
        outcomes: ['pass', 'reject'],
        rejectFeedbackOutput: { port: 'feedback', spec: textPort },
      },
      implement: innerLoop,
    },
    [
      edge('design', 'ok', 'review'),
      edge('review', 'reject', 'again', true),
      edge('review', 'pass', 'implement'),
      edge('implement', 'done', 'done', true),
      edge('implement', 'budget_exhausted', 'again', true),
      edge('implement', 'aborted_exhausted', 'again', true),
    ],
    { again: { outputs: { feedback: textPort } }, done: { outputs: { impl: textPort } } },
    { feedback: textPort },
  );
  const outerLoop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(outer),
    inputMap: {},
    carry: {
      feedback: {
        initialFromParentPort: 'seed',
        fromBodyOutputPort: 'feedback',
        acceptAbortFeedback: true,
      },
    },
    budget: { maxIterations: budget },
    continueOutcomes: ['again'],
    stopOutcomes: ['done'],
    selection: {
      kind: 'last_or_early_exit',
      outputMaps: { done: { impl: 'impl' }, budget_exhausted: {} },
    },
  };
  const root = graph(
    'sdd',
    { sdd: outerLoop },
    [
      edge('sdd', 'done', 'done', true),
      edge('sdd', 'budget_exhausted', 'exhausted', true),
      edge('sdd', 'aborted_exhausted', 'aborted', true),
    ],
    { done: { outputs: { impl: textPort } }, exhausted: { outputs: {} }, aborted: { outputs: {} } },
    { seed: textPort },
  );
  return {
    root,
    outer,
    inner,
    bundle: bundle(root, outer, inner),
    entryArtifacts: { seed: artifact('seed') },
  };
}
export function callTemplate(version = 1) {
  const child: GraphDef = {
    ...graph('child', { work: exec({ piece: textPort }) }, [edge('work', 'ok', 'done', true)], {
      done: { outputs: { piece: textPort } },
    }),
    version,
  };
  const call = (name: string): CallNode => ({
    kind: 'call',
    graphDigest: computeGraphDigest(child),
    inputMap: {},
    outputMaps: { done: { [name]: 'piece' } },
  });
  const root = graph(
    'call-root',
    { A: call('first'), B: call('second') },
    [edge('A', 'done', 'B'), edge('B', 'done', 'done', true)],
    { done: { outputs: { first: textPort, second: textPort } } },
  );
  return { root, child, bundle: bundle(root, child) };
}
