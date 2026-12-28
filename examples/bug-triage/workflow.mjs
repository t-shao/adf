import { object } from '../../packages/cli/dist/index.js';
import { commandNode, file, generatorNode, requiredFile } from '../../packages/cli/dist/index.js';
function verifier(raw) {
    const { regression, ...command } = object(raw, 'verify', [
        'executable',
        'args',
        'timeoutMs',
        'regression',
    ]);
    if (regression !== undefined && typeof regression !== 'boolean')
        throw new Error('Expected a boolean regression output');
    const node = commandNode(command, 'verify', 'candidate');
    if (!regression)
        return node;
    return {
        ...node,
        outputs: { regression: file },
        config: {
            ...node.config,
            outputSpecs: { regression: { kind: 'file', relativePath: 'regression' } },
        },
    };
}
/** Exact worker contracts used by orchestration. */
export function bugTriageExecutionNodes(config, assets) {
    const fix = generatorNode(config.fix, 'fix', 'diagnosis', 'candidate', assets, {
        reproduction: requiredFile,
        previous: { ...file, required: false },
    });
    return {
        reproduce: commandNode(config.reproduce, 'reproduce', 'source', 'reproduction'),
        diagnose: generatorNode(config.diagnose, 'diagnose', 'reproduction', 'diagnosis', assets),
        fix,
        verify: verifier(config.verify),
    };
}


import { bugTriageDefinition, repairKey } from './graph.mjs';
import { commandRunner, samePointer } from '../../packages/runtime/dist/host/index.js';

function output(state, role, port, iteration = 0) {
  return { role, key: repairKey(state, role, iteration), port };
}

function operations({ execute, confirm }) {
  async function run(role, key, inputs, port) {
    const receipt = await execute({ role, key, inputs });
    const artifact = receipt.outputs[port];
    if (artifact?.producerAttemptId !== receipt.attemptId) throw new Error('Missing repair output');
    return artifact;
  }
  return {
    reproduce: ({ key, source }) => run('reproduce', key, { source }, 'reproduction'),
    diagnose: ({ key, reproduction }) => run('diagnose', key, { reproduction }, 'diagnosis'),
    review: (request, state) => ({
      ...request,
      decision: confirm({
        title: '确认诊断',
        detail: '请核对诊断附件，确认后开始修复。',
        artifact: output(state, 'diagnose', 'diagnosis'),
      }) ? 'approve' : 'reject',
    }),
    fix: ({ key, reproduction, diagnosis, previous }) =>
      run('fix', key, { reproduction, diagnosis, ...(previous && { previous }) }, 'candidate'),
    async verify({ key, candidate }) {
      const { outcome, exitCode } = await execute({ role: 'verify', key, inputs: { candidate } });
      if (!['pass', 'reject'].includes(outcome)) throw new Error('Unexpected verifier outcome');
      return exitCode === (outcome === 'pass' ? 0 : 1) ? outcome : 'abort';
    },
  };
}

function round(state, iteration, nodes) {
  const candidate = output(state, 'fix', 'candidate', iteration);
  const verification = { role: 'verify', key: repairKey(state, 'verify', iteration) };
  return {
    round: iteration, candidate, verification,
    ...(nodes.fix.outputs.strategy && { strategy: { ...candidate, port: 'strategy' } }),
    ...(nodes.verify.outputs.regression && { attachment: { ...verification, port: 'regression' } }),
  };
}

function complete(state, { archive, nodes }) {
  if (state.outcome === 'aborted') return { status: 'aborted' };
  const feedback = [];
  if (!state.rounds.length) return { status: 'rejected' };
  const diagnosis = archive.committed(repairKey(state, 'diagnose'), nodes.diagnose.runner).output('diagnosis');
  let final;
  for (const [index, { iteration, decision }] of state.rounds.entries()) {
    if (iteration !== index + 1) throw new Error('Invalid round sequence');
    final = round(state, iteration, nodes);
    const { candidate, verification, attachment } = final;
    const fix = archive.committed(candidate.key, nodes.fix.runner);
    const repair = fix.output(candidate.port);
    const check = archive.committed(verification.key, commandRunner);
    archive.verifiedReport(fix.ref(candidate.port), check.attemptId, 'candidate');
    if (check.result.outcome !== decision || !repair.parents.some(parent => samePointer(parent, diagnosis)))
      throw new Error('Repair verification mismatch');
    if (attachment && !check.output(attachment.port).parents.some(parent => samePointer(parent, repair)))
      throw new Error('Regression does not match the repair');
    const summary = `Repair ${repair.digest.slice(0, 12)} verification result was ${decision}.`;
    const fact = `${summary} Verification applies only to the repair. Diagnosis ${diagnosis.digest}, candidate ${repair.digest}.`;
    const note = { candidate, verification, summary, fact };
    if (nodes.fix.config.memory) feedback.push(note);
    if (nodes.diagnose.config.memory)
      feedback.push({ ...note, recipient: 'diagnose', recipientAttempt: diagnosis.producerAttemptId });
  }
  if (state.outcome !== 'verified') return { status: 'rejected', feedback };
  if (state.rounds.at(-1).decision !== 'pass' || state.rounds.length !== state.iteration)
    throw new Error('Expected a verified final repair');
  return {
    status: 'verified', feedback,
    outputs: [{ ...final.candidate, kind: 'candidate' }, ...(final.attachment ? [final.attachment] : [])],
  };
}

export const bugTriageWorkflow = {
  id: 'bug-triage', revision: 'v1', title: '问题修复',
  nodeLabels: { reproduce: '复现问题', diagnose: '分析原因', review: '确认诊断', fix: '生成修复', verify: '验证修复' },
  publicRoutes: ['diagnosis_declined', 'diagnosis_ready', 'review_stopped', 'approved', 'fix_declined', 'candidate_ready', 'repair_finished', 'retry_fix'],
  bind(parameters, assets) {
    return bugTriageExecutionNodes(object(parameters, 'parameters', ['reproduce', 'diagnose', 'fix', 'verify']), assets);
  },
  evaluation: () => ({ roles: ['reproduce', 'verify'], conditions: {}, candidateInputs: { verify: 'candidate' } }),
  graph(port) {
    const adapter = operations(port);
    return bugTriageDefinition(() => adapter);
  },
  complete,
  evidence(state, { nodes }) {
    if (state.outcome === 'aborted' || state.outcome === 'rejected' || !state.rounds?.length || state.rounds.length !== state.iteration) return;
    const last = state.rounds.at(-1);
    return { ...round(state, last.iteration, nodes), selected: last.decision === 'pass' };
  },
  trend({ rounds }) {
    if (!rounds?.length) return;
    return {
      metrics: [{ key: 'passed', node: 'verify', label: '验证通过' }],
      points: rounds.map(({ iteration, decision }) => ({
        round: iteration, metrics: { passed: Number(decision === 'pass') }, selected: decision === 'pass',
      })),
    };
  },
};
