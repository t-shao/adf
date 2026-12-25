import { existsSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { stopFencedProcess } from '../execution/external.js';
import { agentWorkPath, workspacePath } from '../execution/workspace.js';
import { agentAdapter } from '../plugins/agent-adapters.js';
import type { BlobStore } from '../storage/blob-store.js';
import { FileLock } from '../storage/owner-lock.js';
import type { ProcessRecord, ReceiptStore } from '../storage/receipt-store.js';
import { archiveObservation, clearResult } from './trajectory.js';

function safeWorkspace(dir: string, runId: string, row: ProcessRecord): boolean {
  if (!row.workspace_path) return !row.supervisor_marker;
  if (row.workspace_path !== workspacePath(dir, runId, row.execution_seq)) return false;
  return !existsSync(row.workspace_path) || realpathSync(row.workspace_path) === row.workspace_path;
}

function clearCredentials(row: ProcessRecord): boolean {
  const adapter = agentAdapter({ id: row.runner_id, version: row.runner_version });
  if (!adapter || !row.workspace_path) return true;
  for (const root of [row.workspace_path, agentWorkPath(row.workspace_path)]) {
    if (!existsSync(root)) continue;
    if (realpathSync(root) !== root) return false;
    rmSync(join(root, adapter.home), { recursive: true, force: true });
  }
  return true;
}

/** Persist the fence before requesting stop. Unknown means a later cancel may recheck, not resume. */
export async function cancelProcessGroup(blobs: BlobStore, runId: string, receipts: ReceiptStore) {
  const dir = blobs.dataDir;
  const cancel = FileLock.tryAcquire(join(dir, 'cancel.lock'));
  if (!cancel) throw new Error('Cancellation is already active');
  try {
    if (receipts.cancellation(runId) === 'cancelled') return;
    receipts.requestCancellation(runId);
    for (const row of receipts.cancellationAttempts(runId)) {
      if (row.supervisor_marker && safeWorkspace(dir, runId, row)) await stopFencedProcess(row);
    }
    const ownerPath = join(dir, 'host.lock');
    let owner = FileLock.tryAcquire(ownerPath);
    for (let tries = 0; !owner && tries < 40; tries++) {
      await setTimeout(25);
      owner = FileLock.tryAcquire(ownerPath);
    }
    if (!owner) {
      receipts.finishCancellation(runId, false);
      return;
    }
    let worker: FileLock | undefined;
    try {
      worker = FileLock.tryAcquire(join(dir, 'worker.lock'));
      if (!worker) {
        receipts.finishCancellation(runId, false);
        return;
      }
      for (const row of receipts.cancellationAttempts(runId)) {
        if (
          !(
            safeWorkspace(dir, runId, row) &&
            (await stopFencedProcess(row)) &&
            clearCredentials(row)
          )
        ) {
          receipts.finishCancellation(runId, false);
          return;
        }
        await archiveObservation(blobs, receipts, runId, row.attempt_id);
        clearResult(blobs, row);
      }
      receipts.finishCancellation(runId, true);
    } finally {
      worker?.release();
      owner.release();
    }
  } finally {
    cancel.release();
  }
}
