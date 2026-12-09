import { bundle, edge, graph } from '../../../../fixtures/templates/kernel.js';
import {
  type AssetRef,
  computeGraphDigest,
  type ExecStepNode,
  type LoopNode,
} from '../../../kernel/src/index.js';

const file = { kind: 'file' } as const;
const requiredFile = { ...file, required: true };
const report = { kind: 'eval-report' } as const;

function copy(input: string, output: string, explicit = false): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    activationMode: explicit ? 'explicit' : 'auto',
    inputs: { [input]: requiredFile },
    outputs: { [output]: file },
    outcomes: ['ok'],
    config: {
      executable: '/bin/cp',
      args: [`{{input.${input}}}`, `{{output.${output}}}`],
      inputFiles: { [input]: 'input' },
      outputSpecs: { [output]: { kind: 'file', relativePath: 'output' } },
      successOutcome: 'ok',
    },
  };
}

export function benchmarkBWorkflow(
  manifest: string,
  executable: string,
  promptRef: AssetRef,
  tamper?: 'prepare_baseline' | 'B',
  runner: 'codex' | 'agy' = 'codex',
) {
  const stepB = copy('analysis', 'draft');
  const body = graph(
    'body',
    {
      A: copy('baseline', 'analysis', true),
      B: tamper === 'B' ? { ...stepB, config: { ...stepB.config, timeoutMs: 12345 } } : stepB,
      C: {
        kind: 'exec',
        runner: { id: runner, version: 1 },
        activationMode: 'explicit',
        inputs: { draft: requiredFile },
        outputs: { candidate: file },
        outcomes: ['ok'],
        config: {
          executable,
          promptRef,
          sandbox: runner === 'agy' ? true : 'read-only',
          inputFiles: { draft: 'draft' },
          outputSpecs: {
            candidate: {
              kind: 'file',
              ...(runner === 'agy' ? { relativePath: 'candidate' } : { fromLastMessage: true }),
            },
          },
          successOutcome: 'ok',
        },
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
          evalSpecDigest: manifest,
          passOutcome: 'ok',
          failOutcome: 'ok',
        },
      },
    },
    [
      edge('A', 'ok', 'B'),
      edge('B', 'ok', 'C'),
      edge('C', 'ok', 'evaluate'),
      edge('evaluate', 'ok', 'again', true),
    ],
    { again: { outputs: { candidate: file, report } } },
    { baseline: requiredFile },
  );
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    inputMap: { baseline: 'baseline' },
    carry: {},
    budget: { maxIterations: 1 },
    continueOutcomes: ['again'],
    stopOutcomes: [],
    selection: {
      kind: 'best_evaluated',
      candidateBodyPort: 'candidate',
      reportBodyPort: 'report',
      evalSpecDigest: manifest,
      objectiveMetric: 'score',
      direction: 'maximize',
      bestCandidateParentPort: 'best',
      bestReportParentPort: 'bestReport',
    },
  };
  const prepare = copy('source', 'baseline');
  const root = graph(
    'root',
    {
      prepare_baseline:
        tamper === 'prepare_baseline'
          ? { ...prepare, config: { ...prepare.config, timeoutMs: 12345 } }
          : prepare,
      search: loop,
      consume_winner: copy('best', 'consumed'),
    },
    [
      edge('prepare_baseline', 'ok', 'search'),
      edge('search', 'completed_with_incumbent', 'consume_winner'),
      edge('search', 'target_met', 'consume_winner'),
      edge('search', 'no_valid_candidate', 'bad', true),
      edge('consume_winner', 'ok', 'done', true),
    ],
    { done: { outputs: { best: file, bestReport: report, consumed: file } }, bad: { outputs: {} } },
    { source: requiredFile },
  );
  return bundle(root, body);
}
