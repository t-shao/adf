import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
} from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import type { BlobStore } from '../../storage/blob-store.js';
import type { MemorySnapshot } from './catalog.js';
import { type SelectionCounts, selectionCounts } from './catalog.js';
import type { MemoryObserver } from './events.js';
import type { MemoryManifest } from './run.js';

const activityFile = 'memory-events.jsonl';
const maxBytes = 2 * 1024 * 1024;

export function appendMemoryLog(path: string, line: string, durable: boolean) {
  const flags =
    constants.O_APPEND |
    constants.O_CREAT |
    constants.O_WRONLY |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK;
  const descriptor = openSync(path, flags, 0o600);
  try {
    const file = fstatSync(descriptor);
    if (!file.isFile() || file.nlink !== 1) throw new Error('Invalid memory log');
    appendFileSync(descriptor, `${line}\n`);
    if (durable) fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Only run-local projections. Never open the project or ask the provider during status. */
export function recordMemoryActivity(directory: string): MemoryObserver {
  return event => {
    if (event.event !== 'feedback' && event.event !== 'selection') return;
    appendMemoryLog(
      join(directory, activityFile),
      JSON.stringify({ at: Date.now(), ...event }),
      false,
    );
  };
}

interface RoleActivity {
  selection?: SelectionCounts;
  feedback: number;
  uncertain: number;
  sessions: number;
  listed: number;
  queried: number;
  reads: number;
  bytes: number;
  refused: number;
  unknownEntry: number;
  callLimit: number;
  byteLimit: number;
}

export interface MemoryActivity {
  readonly partial: boolean;
  readonly roles: Readonly<Record<string, RoleActivity>>;
}

function readEvents(path: string, visit: (row: Record<string, unknown>) => void): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(descriptor);
    if (!file.isFile() || file.nlink !== 1 || file.size > maxBytes) return false;
    const bytes = Buffer.alloc(file.size);
    const length = readSync(descriptor, bytes);
    const lines = bytes.toString('utf8', 0, length).split('\n');
    const tail = lines.pop();
    for (const line of lines) visit(JSON.parse(line));
    return length === file.size && tail === '';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid activity count');
  return value;
}

/** Owner-only. The caller obtains the digest from the verified run manifest. */
export function readMemoryCatalog(blobs: BlobStore, role: string, identity: string) {
  const snapshot: MemorySnapshot = JSON.parse(blobs.read(identity, 2 * 1024 * 1024).toString());
  if (
    snapshot.version !== 'adf.memory-catalog/v1' ||
    snapshot.scope.role !== role ||
    digest(snapshot) !== identity
  )
    throw new Error('Invalid memory snapshot');
  const entries = snapshot.entries.map((entry, index) => ({
    id: `M${index + 1}`,
    entry,
    reads: 0,
  }));
  const complete = readEvents(join(blobs.dataDir, 'memory-recall.jsonl'), row => {
    if (row.role !== role || row.snapshot !== identity || row.event !== 'recall') return;
    const item = entries.find(item => item.id === row.id);
    if (
      !item ||
      !row.attemptId ||
      row.response !== digest(item.entry) ||
      digest(row.sources) !== digest(item.entry.sources.map(source => source.id))
    )
      throw new Error('Recall does not match the frozen memory');
    item.reads++;
  });
  return { entries, scope: snapshot.scope, partial: !complete };
}

/** Best effort counters only. No raw row, provider response or document text leaves the reader. */
export function readMemoryActivity(directory: string, manifest: MemoryManifest): MemoryActivity {
  const roles = new Map<string, RoleActivity>();
  for (const role of Object.keys(manifest.snapshots)) {
    roles.set(role, {
      feedback: 0,
      uncertain: 0,
      sessions: 0,
      listed: 0,
      queried: 0,
      reads: 0,
      bytes: 0,
      refused: 0,
      unknownEntry: 0,
      callLimit: 0,
      byteLimit: 0,
    });
  }
  const feedback = new Map<string, boolean>();
  const sessions = new Set<string>();
  const listed = new Set<string>();
  const queried = new Set<string>();
  const events = readEvents(join(directory, activityFile), row => {
    if (typeof row.role !== 'string' || row.runId !== manifest.runId) return;
    const role = roles.get(row.role);
    if (!role) return;
    if (row.event === 'selection' && row.snapshot === manifest.snapshots[row.role]) {
      const counts = selectionCounts();
      for (const key of Object.keys(counts) as (keyof SelectionCounts)[]) {
        counts[key] = count((row.counts as SelectionCounts)[key]);
      }
      role.selection = counts;
    }
    if (row.event === 'feedback' && typeof row.id === 'string') {
      // A recovered evaluation may report the same committed document again.
      const key = `${row.role}/${row.id}`;
      if (!feedback.has(key)) role.feedback++;
      if (feedback.get(key)) role.uncertain--;
      const uncertain = row.state !== 'local' && row.state !== 'completed';
      if (uncertain) role.uncertain++;
      feedback.set(key, uncertain);
    }
  });
  const audit = readEvents(join(directory, 'memory-recall.jsonl'), row => {
    if (typeof row.role !== 'string' || row.snapshot !== manifest.snapshots[row.role]) return;
    const role = roles.get(row.role);
    if (!role || typeof row.attemptId !== 'string') return;
    const attempt = `${row.role}/${row.attemptId}`;
    if (row.event === 'start' && !sessions.has(attempt)) {
      sessions.add(attempt);
      role.sessions++;
    }
    if (row.event === 'listed' && !listed.has(attempt)) {
      listed.add(attempt);
      role.listed++;
    }
    if (row.event === 'recall') {
      role.bytes += count(row.bytes);
      role.reads++;
      if (!queried.has(attempt)) role.queried++;
      queried.add(attempt);
    }
    if (row.event === 'refused') {
      role.refused++;
      if (row.reason === 'unknown_entry') role.unknownEntry++;
      if (row.reason === 'call_limit') role.callLimit++;
      if (row.reason === 'byte_limit') role.byteLimit++;
    }
  });
  const partial = !events || !audit || [...roles.values()].some(role => !role.selection);
  return { partial, roles: Object.fromEntries(roles) };
}
