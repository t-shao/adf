import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trace } from '@opentelemetry/api';

const traceIdFile = 'trace-id';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Call under the existing owner write lock, after admitting the run. */
export function linkWorkflowRun(
  directory: string,
  workflow: 'bug-triage' | 'compiler-opt' | 'gepa-compiler-prompt' | 'registered',
): void {
  const span = trace.getActiveSpan();
  if (!span?.isRecording()) return;
  span.setAttribute('adf.workflow', workflow);
  try {
    const handle = join(directory, traceIdFile);
    const id = readOrCreateId(handle);
    if (id) span.setAttribute('adf.run.correlation_id', id);
    else span.addEvent('adf.correlation.unavailable');
  } catch {
    // Telemetry is optional. Never use this file for recovery or to authorize work.
    span.addEvent('adf.correlation.unavailable');
  }
}

function readOrCreateId(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const id = randomUUID();
    writeFileSync(path, id, { flag: 'wx', mode: 0o600, flush: true });
    return id;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size !== 36)
      return undefined;
    const contents = Buffer.alloc(36);
    if (readSync(fd, contents, 0, contents.length, 0) !== contents.length) return undefined;
    const id = contents.toString('utf8');
    return uuid.test(id) ? id : undefined;
  } finally {
    closeSync(fd);
  }
}
