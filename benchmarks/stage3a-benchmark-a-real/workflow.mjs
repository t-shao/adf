import { computeGraphDigest, computeBundleDigest } from '../../packages/kernel/dist/index.js';

const file = { kind: 'file' };
const requiredFile = { ...file, required: true };
const report = { kind: 'eval-report' };

function edge(from, outcome, target, exit = false) {
  return {
    id: from + ':' + outcome,
    from,
    outcome,
    to: exit ? { kind: 'graph_outcome', outcome: target } : { kind: 'node', nodeId: target },
  };
}

export function workflow(generate, evalSpecDigest, maxIterations) {
  const body = {
    id: 'optimization-round',
    version: 1,
    entryNodeId: 'generate',
    inputs: { source: requiredFile, previous: requiredFile },
    nodes: {
      generate: {
        ...generate,
        kind: 'exec',
        activationMode: 'explicit',
        inputs: { source: requiredFile, previous: requiredFile },
        outputs: { candidate: file },
        outcomes: ['ok'],
      },
      evaluate: {
        kind: 'exec',
        runner: { id: 'shell-evaluator', version: 1 },
        inputs: { candidate: requiredFile },
        outputs: { report },
        outcomes: ['ok'],
        config: {
          candidatePort: 'candidate',
          reportOutputPort: 'report',
          evalSpecDigest,
          passOutcome: 'ok',
          failOutcome: 'ok',
          timeoutMs: 120000,
        },
      },
    },
    edges: [edge('generate', 'ok', 'evaluate'), edge('evaluate', 'ok', 'again', true)],
    outcomes: { again: { outputs: { candidate: file, report } } },
  };
  const bodyGraphDigest = computeGraphDigest(body);
  const root = {
    id: 'optimization',
    version: 1,
    entryNodeId: 'search',
    inputs: { source: requiredFile },
    nodes: {
      search: {
        kind: 'loop',
        bodyGraphDigest,
        inputMap: { source: 'source' },
        carry: { previous: { initialFromParentPort: 'source', fromBodyOutputPort: 'candidate' } },
        budget: { maxIterations },
        continueOutcomes: ['again'],
        stopOutcomes: [],
        selection: {
          kind: 'best_evaluated',
          candidateBodyPort: 'candidate',
          reportBodyPort: 'report',
          evalSpecDigest,
          objectiveMetric: 'speedup',
          direction: 'maximize',
          bestCandidateParentPort: 'bestCandidate',
          bestReportParentPort: 'bestReport',
        },
      },
    },
    edges: [
      edge('search', 'completed_with_incumbent', 'done', true),
      edge('search', 'target_met', 'done', true),
      edge('search', 'no_valid_candidate', 'bad', true),
    ],
    outcomes: {
      done: { outputs: { bestCandidate: file, bestReport: report } },
      bad: { outputs: {} },
    },
  };
  const entry = computeGraphDigest(root);
  const core = { irVersion: 'wf.ir/v1', entry, graphs: { [entry]: root, [bodyGraphDigest]: body } };
  return { ...core, bundleDigest: computeBundleDigest(core) };
}
