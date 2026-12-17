import { existsSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { stopFencedProcess } from '../execution/external.js';
import { agentWorkPath, workspacePath } from '../execution/workspace.js';
import { FileLock } from '../storage/owner-lock.js';
import type { NativeProcessRow, NativeReceipts } from './receipts.js';

function safeWorkspace(dir: string, runId: string, row: NativeProcessRow): boolean {
  if (!row.workspace_path) return !row.supervisor_marker;
  if (row.workspace_path !== workspacePath(dir, runId, row.execution_seq)) return false;
  return !existsSync(row.workspace_path) || realpathSync(row.workspace_path) === row.workspace_path;
}

function clearCredentials(row: NativeProcessRow): boolean {
  if (row.runner_id !== 'codex' || !row.workspace_path) return true;
  for (const root of [row.workspace_path, agentWorkPath(row.workspace_path)]) {
    if (!existsSync(root)) continue;
    if (realpathSync(root) !== root) return false;
    rmSync(join(root, '.adf-codex-home'), { recursive: true, force: true });
  }
  return true;
}

/** Persist the fence before requesting stop. Unknown means a later cancel may recheck, not resume. */
export async function cancelNativeProcessGroup(
  dir: string,
  runId: string,
  receipts: NativeReceipts,
) {
  const cancel = FileLock.tryAcquire(join(dir, 'native-cancel.lock'));
  if (!cancel) throw new Error('Native cancellation is already active');
  try {
    if (receipts.cancellation(runId) === 'cancelled') return;
    receipts.requestCancellation(runId);
    for (const row of receipts.cancellationAttempts(runId)) {
      if (row.supervisor_marker && safeWorkspace(dir, runId, row)) await stopFencedProcess(row);
    }
    const ownerPath = join(dir, 'native-owner.lock');
    let owner = FileLock.tryAcquire(ownerPath);
    for (let tries = 0; !owner && tries < 40; tries++) {
      await setTimeout(25);
      owner = FileLock.tryAcquire(ownerPath);
    }
    if (!owner) {
      receipts.finishCancellation(runId, false);
      return;
    }
    try {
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
      }
      receipts.finishCancellation(runId, true);
    } finally {
      owner.release();
    }
  } finally {
    cancel.release();
  }
}
