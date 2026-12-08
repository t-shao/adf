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
export {
  applyEvents,
  evaluateEvalGate,
  projectTrajectory,
  resolveGraphOutputs,
} from './reducer.js';
export * from './types.js';
export { computeBindingDigest, computeEnvelopeDigest } from './utils.js';
export { validateBundle } from './validator.js';
