import { captureEvaluation, type ExperimentArm } from '@adf/experiment';
import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import type { FrozenHoldout, Holdout, HoldoutPair } from '../../src/host/rsi/gate.js';

export function syntheticHoldout(name = 'speed'): Holdout {
  return {
    controlsDigest: digest(['synthetic-controls', name]),
    taskDigest: digest(['synthetic-task', name]),
    memoryDigest: digest(['synthetic-snapshot', name]),
    sourceCheckpoint: `synthetic-non-os-${name}`,
    evaluator: { id: 'synthetic-non-os', version: 1 },
    gate: {
      gateId: name,
      evalSpecDigest: digest(['synthetic-spec', name]),
      objectiveMetric: 'cost',
      direction: 'minimize',
      minImprovement: 1,
      limits: [{ metric: 'quality', direction: 'at_least', value: 98 }],
    },
  };
}

export function syntheticPair(
  test: FrozenHoldout,
  cost = 8,
  hardPassed = true,
  quality = 99,
  binary?: { baselineFailure?: 'correctness_failed' | 'timeout' },
): HoldoutPair {
  const { plan, sourceCheckpoint, experimentDigest } = test;
  function arm(side: 'baseline' | 'proposed'): ExperimentArm {
    const name = `synthetic-non-os-${experimentDigest}-${side}`;
    const candidate = {
      ref: { id: side, version: 1, digest: digest([name, 'candidate']) },
      attemptId: `${name}-generate`,
      envelopeDigest: digest(name),
      ...(plan.memoryDigest ? { memoryDigest: plan.memoryDigest } : {}),
    };
    const failure = side === 'baseline' ? binary?.baselineFailure : undefined;
    const payload = {
      candidatePointer: candidate.ref,
      generatorEnvelopeDigest: candidate.envelopeDigest,
      evaluator: { ...plan.evaluator, envelopeDigest: digest([name, 'evaluate']) },
      evalSpecDigest: plan.gate.evalSpecDigest,
      hardGatePassed: !failure && (side === 'baseline' || hardPassed),
      ...(failure ? { failureCategory: failure } : {}),
      metrics: binary ? {} : side === 'baseline' ? { cost: 10, quality: 99 } : { cost, quality },
    };
    const attemptId = `${name}-evaluate`;
    const report: ArtifactRef = {
      kind: 'eval-report',
      id: 'synthetic-report',
      version: 1,
      digest: digest(payload),
      parents: [candidate.ref],
      producerAttemptId: attemptId,
      evalReport: payload,
    };
    return {
      experimentDigest,
      variantDigest: plan.variants[side],
      sourceCheckpoint,
      candidate,
      report,
      evaluation: captureEvaluation(
        candidate,
        payload.evalSpecDigest,
        { attemptId, evaluator: payload.evaluator },
        report,
      ),
    };
  }
  return { baseline: arm('baseline'), proposed: arm('proposed') };
}
