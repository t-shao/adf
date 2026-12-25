import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureEvaluation } from '@adf/experiment';
import type { RunArchive } from './archive.js';
import { evaluationRunner } from './runner-identities.js';

const converter = fileURLToPath(new URL('../../python/atif_trajectory.py', import.meta.url));

/** An evaluation is optional. If requested, require this exact candidate, producer and
 * evaluator receipt. Never join by content, iteration, time, or a caller-supplied report. */
function developmentReport(archive: RunArchive, producerId: string, evaluatorId: string) {
  const producer = archive.attempt(producerId);
  const evaluator = archive.attempt(evaluatorId);
  const source = archive.context(producerId);
  const target = archive.context(evaluatorId);
  const candidate = producer.output('candidate');
  const report = evaluator.output('report');
  if (
    source?.trajectory?.partition !== 'development' ||
    source.role !== 'generate' ||
    target?.role !== 'evaluate' ||
    target.manifestDigest !== source.manifestDigest ||
    !archive.consumed(evaluatorId, candidate) ||
    !report.evalReport ||
    evaluator.result.outcome !== (report.evalReport.hardGatePassed ? 'pass' : 'reject')
  )
    throw new Error('Expected a matching development evaluation');
  captureEvaluation(
    { ref: candidate, attemptId: producerId, envelopeDigest: producer.envelopeDigest },
    report.evalReport.evalSpecDigest,
    {
      attemptId: evaluatorId,
      evaluator: { ...evaluationRunner, envelopeDigest: evaluator.envelopeDigest },
    },
    report,
  );
  return report;
}

/** Local owner API for Inspector and development optimizers. Python is a trusted local
 * interpreter selected by the caller, never by a workflow, agent, remote request or blob. */
export function readDevelopmentTrajectory(
  archive: RunArchive,
  attemptId: string,
  options: { python: string; evaluationAttemptId?: string },
) {
  const source = archive.trajectorySource(attemptId);
  if (source.status !== 'captured') return source;
  const report =
    options.evaluationAttemptId === undefined
      ? undefined
      : developmentReport(archive, attemptId, options.evaluationAttemptId);
  if (!isAbsolute(options.python)) throw new Error('Expected an absolute ATIF interpreter path');
  const { evidence, prompt, raw } = source;
  const header = Buffer.from(`${JSON.stringify({ evidence, prompt })}\n`);
  const result = spawnSync(options.python, ['-I', '-B', converter], {
    input: Buffer.concat([header, raw]),
    env: {},
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  // Never echo interpreter diagnostics. They can include a fragment of the private input.
  if (result.status !== 0 || !result.stdout?.length)
    return {
      status:
        result.status === 2 ||
        (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
          ? ('sdk_unavailable' as const)
          : ('conversion_failed' as const),
    };
  return { status: 'available' as const, atif: result.stdout, evidence, ...(report && { report }) };
}
