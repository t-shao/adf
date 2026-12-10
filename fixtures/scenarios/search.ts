import { artifact, report } from '../templates/kernel.js';
import type { Driver } from './driver.js';

export function runSearch(
  driver: Driver,
  iteration: number,
  score: number,
  hard = true,
  options: {
    mismatch?: 'candidate' | 'spec' | 'attribution' | 'evaluator';
    stop?: boolean;
    router?: boolean;
  } = {},
) {
  const generatorAttempt = driver.compile(driver.attempt('G'));
  const candidate = artifact(`C${iteration}`, generatorAttempt.id, {
    parents: [{ id: 'source', version: iteration, digest: `source-${iteration}` }],
  });
  driver.success({ candidate }, 'ok', generatorAttempt);
  const evaluatorAttempt = driver.compile(driver.attempt('E'));
  const reportRef = report(
    `R${iteration}`,
    candidate,
    generatorAttempt,
    evaluatorAttempt,
    score,
    hard,
    options.mismatch === 'candidate'
      ? { candidatePointer: { ...candidate, id: 'wrong' } }
      : options.mismatch === 'spec'
        ? { evalSpecDigest: 'wrong' }
        : options.mismatch === 'attribution'
          ? { generatorEnvelopeDigest: 'wrong' }
          : options.mismatch === 'evaluator'
            ? {
                evaluator: {
                  id: evaluatorAttempt.runner.id,
                  version: evaluatorAttempt.runner.version,
                  envelopeDigest: 'wrong',
                },
              }
            : hard
              ? {}
              : { failureCategory: 'candidate_compile_error' },
  );
  driver.success(
    { report: reportRef },
    options.stop && !options.router ? 'stop' : 'ok',
    evaluatorAttempt,
  );
  if (options.router) {
    driver.success({}, options.stop ? 'stop' : 'ok', driver.attempt('C'));
  }
  return { candidate, report: reportRef };
}
