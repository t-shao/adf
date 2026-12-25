import { realpathSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { type CompiledEnvelope, canonicalJson, computeCanonicalDigest } from '@adf/kernel';
import { AGY_RESULT } from '../execution/agy-toolchain.js';
import { type AgySource, isAgySource } from '../execution/agy-transcript.js';
import { trajectoryLimit } from '../execution/supervisor.js';
import { workspacePath } from '../execution/workspace.js';
import { admittedAgent } from '../host/runner-identities.js';
import type { BlobStore } from '../storage/blob-store.js';
import { readBoundedPrivateFile } from '../storage/paths.js';
import type { ProcessRecord, ReceiptStore } from '../storage/receipt-store.js';
import type { ArchivedContext } from './identity.js';

export function trajectoryGrant(envelope: CompiledEnvelope): Pick<ArchivedContext, 'trajectory'> {
  if (envelope.toolPermissions?.trajectory !== 'development') return {};
  const agentVersion = envelope.payload[`${envelope.plugin.id}Version`];
  const { model } = envelope.payload.config as { model?: string };
  if (!admittedAgent(envelope.plugin) || typeof agentVersion !== 'string' || !agentVersion)
    throw new Error('Missing authorized agent version');
  return {
    trajectory: { partition: 'development', agentVersion, ...(model && { requestedModel: model }) },
  };
}

/** Index the supervisor's observation independently of the task verdict, including cancellation.
 * No provider messages or tool calls belong in the receipt database. */
interface Observation extends Partial<AgySource> {
  status: 'captured' | 'empty' | 'oversize';
  bytes: number;
  digest: string;
  promptDigest?: string;
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

function valid(value: Observation, runner: string) {
  // Do not spread unknown fields from the observation over the bound receipt identity.
  return (
    ((value.format === undefined &&
      value.nativeSessionId === undefined &&
      value.nativeStatus === undefined) ||
      (runner === 'agy' && isAgySource(value))) &&
    Object.keys(value).every(key =>
      [
        'format',
        'nativeSessionId',
        'nativeStatus',
        'status',
        'bytes',
        'digest',
        'promptDigest',
        'startedAt',
        'durationMs',
        'exitCode',
        'signal',
        'timedOut',
      ].includes(key),
    ) &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    value.status ===
      (value.bytes > trajectoryLimit ? 'oversize' : value.bytes ? 'captured' : 'empty') &&
    typeof value.digest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.digest) &&
    (value.promptDigest === undefined ||
      (typeof value.promptDigest === 'string' && /^[a-f0-9]{64}$/.test(value.promptDigest))) &&
    typeof value.startedAt === 'string' &&
    Number.isFinite(Date.parse(value.startedAt)) &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0 &&
    (value.exitCode === null || Number.isSafeInteger(value.exitCode)) &&
    (value.signal === null || typeof value.signal === 'string') &&
    typeof value.timedOut === 'boolean'
  );
}

function observationKey(row: ProcessRecord, binding: string) {
  return computeCanonicalDigest([
    'adf.trajectory-source/v1',
    row.run_id,
    row.attempt_id,
    binding,
    row.envelope_digest,
    row.runner_id,
    row.runner_version,
  ]);
}

function controlRoot(blobs: BlobStore, row: ProcessRecord) {
  const expected = workspacePath(blobs.dataDir, row.run_id, row.execution_seq);
  if (row.workspace_path !== expected || realpathSync(expected) !== expected)
    throw new Error('Invalid trajectory workspace');
  return expected;
}

/** Only after the worker or cancellation fence has established that all writers stopped. */
export async function archiveObservation(
  blobs: BlobStore,
  receipts: ReceiptStore,
  runId: string,
  attemptId: string,
) {
  try {
    const row = receipts.processEvidence(runId, attemptId);
    if (
      !row?.binding ||
      !row.supervisor_marker ||
      !admittedAgent({ id: row.runner_id, version: row.runner_version })
    )
      return;
    const contextDigest = receipts.contextDescriptor(runId, attemptId, row.binding);
    if (!contextDigest) return;
    const context: ArchivedContext = JSON.parse(blobs.read(contextDigest, 128 * 1024).toString());
    if (
      context.trajectory?.partition !== 'development' ||
      context.envelopeDigest !== row.envelope_digest
    )
      return;
    const root = controlRoot(blobs, row);
    const seal = join(root, '.adf-supervisor-observation.json');
    const raw = join(root, '.adf-supervisor-stream');
    const { launchToken, ...observed } = JSON.parse(readBoundedPrivateFile(seal, 4096).toString());
    if (launchToken !== row.launch_token || !valid(observed, row.runner_id)) return;
    // Older archived descriptors may contain AGY stream-json. Never seal a new
    // AGY observation without the native transcript and its session identity.
    if (row.runner_id === 'agy' && !isAgySource(observed)) return;
    const key = observationKey(row, row.binding);
    if (!receipts.artifactDescriptor(key)) {
      if (observed.status === 'captured') {
        const bytes = readBoundedPrivateFile(raw, trajectoryLimit);
        if (
          bytes.length !== observed.bytes ||
          (await blobs.putBytes(bytes, observed.digest)).digest !== observed.digest
        )
          return;
      }
      const descriptor = await blobs.putBytes(Buffer.from(canonicalJson({ key, observed })));
      receipts.recordArtifact(key, descriptor.digest);
    }
    if (observed.status === 'captured') rmSync(raw, { force: true });
    unlinkSync(seal);
  } catch {
    // A missing seal, IO failure or interrupted collection grants no read access.
  }
}

export function clearResult(blobs: BlobStore, row?: ProcessRecord) {
  if (!row?.workspace_path || row.runner_id !== 'agy') return;
  try {
    // Only needed for replay before a terminal receipt. Never keep a second response log.
    unlinkSync(join(controlRoot(blobs, row), AGY_RESULT));
  } catch {
    // No result was created, or cleanup failed. Never change a committed verdict.
  }
}

export function observation(
  blobs: BlobStore,
  receipts: ReceiptStore,
  row: ProcessRecord,
  binding: string,
) {
  const key = observationKey(row, binding);
  const descriptor = receipts.artifactDescriptor(key);
  if (!descriptor) return;
  const record: { key: string; observed: Observation } = JSON.parse(
    blobs.read(descriptor, 4096).toString(),
  );
  if (record.key !== key || !valid(record.observed, row.runner_id))
    throw new Error('Invalid trajectory descriptor');
  return record.observed;
}
