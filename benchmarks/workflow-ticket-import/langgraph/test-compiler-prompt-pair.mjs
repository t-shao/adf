import { computeCanonicalDigest } from '../../../packages/kernel/dist/index.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { createCompilerPromptPair } from '../../../packages/runtime/dist/workflow/compiler-prompt-pair.js';

const ref = (id, digest = 'a'.repeat(64)) => ({ id, version: 1, digest });
const directory = mkdtempSync(join(tmpdir(), 'adf-prompt-pair-'));
try {
  for (const [scenario, proposedScore, hardPassed] of [
    ['improve', 3, true],
    ['regress', 1, true],
    ['hard-fail', 0, false],
  ]) {
    const file = join(directory, scenario + '.sqlite');
    const plan = {
      pairId: scenario, evaluator: { id: 'shell-evaluator', version: 1 },
      spec: {
        source: ref('source'), evalSpecDigest: 'b'.repeat(64), metric: 'score', direction: 'maximize',
      },
      controlsDigest: 'c'.repeat(64),
      minImprovement: 1,
      prompts: { baseline: 'd'.repeat(64), proposed: 'e'.repeat(64) },
    };
    const calls = [];
    const controls = {
      prepare: async ({ spec }) => {
        calls.push('prepare');
        assert.deepEqual(spec.source, plan.spec.source);
        return ref('frozen-baseline');
      },
      arm: (label, prompt) => ({
        generate: async ({ baseline, spec }) => {
          calls.push(label + ':generate');
          assert.equal(baseline.id, 'frozen-baseline');
          assert.equal(prompt, plan.prompts[label]);
          return { ref: ref(label + '-candidate'), attemptId: spec.runId + '-gen', envelopeDigest: prompt };
        },
        evaluate: async ({ spec, candidate }) => {
          calls.push(label + ':evaluate');
          assert.equal(spec.evalSpecDigest, plan.spec.evalSpecDigest);
          const evaluator = { ...plan.evaluator, envelopeDigest: 'f'.repeat(64) };
          const payload = {
            candidatePointer: candidate.ref, generatorEnvelopeDigest: candidate.envelopeDigest,
            evaluator, evalSpecDigest: spec.evalSpecDigest, hardGatePassed: label === 'baseline' || hardPassed,
            metrics: { score: label === 'baseline' ? 2 : proposedScore },
          };
          return {
            ref: ref(label + '-report', computeCanonicalDigest(payload)), attemptId: spec.runId + '-eval', candidate: candidate.ref,
            candidateAttemptId: candidate.attemptId, generatorEnvelopeDigest: candidate.envelopeDigest,
            evalSpecDigest: spec.evalSpecDigest, evaluator,
            hardPassed: label === 'baseline' || hardPassed,
            metrics: { score: label === 'baseline' ? 2 : proposedScore },
          };
        },
        consume: async ({ winner }) => {
          calls.push(label + ':consume');
          return ref(label + '-consumed', winner.candidate.ref.digest);
        },
      }),
    };
    const saver = SqliteSaver.fromConnString(file);
    const first = await createCompilerPromptPair(plan, saver, controls).run();
    saver.db.close();
    const before = [...calls];
    const reopened = SqliteSaver.fromConnString(file);
    const pair = createCompilerPromptPair(plan, reopened, controls);
    assert.deepEqual(await pair.read(first.sourceCheckpoint), first);
    const loadReport = async pointer => {
      const arm = pointer.id.startsWith('baseline') ? first.baseline : first.proposed;
      return {
        ...pointer,
        kind: 'eval-report',
        producerAttemptId: arm.evaluation.attemptId,
        parents: [arm.candidate.ref],
        evalReport: {
          candidatePointer: arm.candidate.ref,
          generatorEnvelopeDigest: arm.candidate.envelopeDigest,
          evaluator: { id: 'shell-evaluator', version: 1, envelopeDigest: 'f'.repeat(64) },
          evalSpecDigest: plan.spec.evalSpecDigest,
          hardGatePassed: arm.evaluation.hardPassed,
          metrics: arm.evaluation.metrics,
        },
      };
    };
    const decision = await pair.compare(first.sourceCheckpoint, loadReport);
    assert.equal(decision.comparable, hardPassed);
    if (hardPassed) assert.equal(decision.verdict.decision, scenario === 'improve' ? 'accept' : 'reject');
    await assert.rejects(pair.compare(first.sourceCheckpoint, async pointer => {
      const report = await loadReport(pointer);
      return { ...report, evalReport: { ...report.evalReport, evalSpecDigest: '9'.repeat(64) } };
    }), /does not match/);
    assert.deepEqual(await pair.run(), first);
    await assert.rejects(pair.read('wrong-checkpoint'), /checkpoint changed/);
    await assert.rejects(
      createCompilerPromptPair({ ...plan, controlsDigest: 'f'.repeat(64) }, reopened, controls).read(),
      /frozen post-prepare checkpoint/,
    );
    assert.equal(first.baseline.evaluation.metrics.score, 2);
    assert.equal(first.proposed.evaluation.metrics.score, proposedScore);
    assert.equal(first.proposed.evaluation.hardPassed, hardPassed);
    assert.notEqual(first.baseline.candidate.attemptId, first.proposed.candidate.attemptId);
    assert.deepEqual(calls, before);
    assert.equal(calls.filter(call => call === 'prepare').length, 1);
    assert.equal(calls.includes('proposed:consume'), hardPassed);
    reopened.db.close();
  }
  console.log('Compiler prompt pair: three SQLite cases, one prepare per pair, zero work on reopen');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
