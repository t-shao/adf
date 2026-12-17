export const KERNEL_IR_VERSION = 'wf.ir/v1' as const;
export {
  canonicalJson,
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
  normalizeJsonValue,
} from './digest.js';
export { advance, initRun } from './engine.js';
export { initFork } from './fork.js';
export { projectLoopScore } from './loop-score.js';
export {
  applyEvents,
  projectTrajectory,
  resolveGraphOutputs,
} from './reducer.js';
export { projectWaitingReasons } from './transaction.js';
export * from './types.js';
export {
  computeBindingDigest,
  computeEnvelopeDigest,
  isEvaluationReportArtifact,
  validCompiledEnvelope,
} from './utils.js';
export { validateBundle } from './validator.js';
