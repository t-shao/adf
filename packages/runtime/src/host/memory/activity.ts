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
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { memoryPointer, memoryPort } from '../../plugins/agent-memory.js';
import type { BlobStore } from '../../storage/blob-store.js';
import type { RunArchive } from '../archive.js';
import {
  brief,
  type MemorySnapshot,
  recallTargets,
  type SelectionCounts,
  selectionCounts,
} from './catalog.js';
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
  inherited?: true;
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
    let complete = length === file.size && tail === '';
    for (const line of lines) {
      try {
        visit(JSON.parse(line));
      } catch {
        // One damaged receipt must not hide later, independently verifiable reads.
        complete = false;
      }
    }
    return complete;
  } catch (error) {
    return descriptor === undefined && (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid activity count');
  return value;
}

/** Aggregate counts and the detail page must agree on what the agent actually opened. */
function openCatalog(
  blobs: BlobStore,
  role: string,
  identity: string,
  archive?: Pick<RunArchive, 'hasAttempt'>,
) {
  const snapshot: MemorySnapshot = JSON.parse(blobs.read(identity, 2 * 1024 * 1024).toString());
  if (
    snapshot.version !== 'adf.memory-catalog/v1' ||
    snapshot.scope.role !== role ||
    digest(snapshot) !== identity
  )
    throw new Error('Invalid memory snapshot');
  const targets = recallTargets(snapshot);
  const verified = new Map<string, string>();
  const input = { port: memoryPort, ref: memoryPointer(role, identity) };
  function caller(row: Record<string, unknown>) {
    if (typeof row.attemptId !== 'string' || !row.attemptId)
      throw new Error('Missing memory attempt');
    if (archive) {
      if (typeof row.envelopeDigest !== 'string') throw new Error('Missing recall envelope');
      if (verified.get(row.attemptId) !== row.envelopeDigest) {
        if (!archive.hasAttempt(row.attemptId, row.envelopeDigest, role, input))
          throw new Error('Recall does not match the calling attempt');
        verified.set(row.attemptId, row.envelopeDigest);
      }
    }
    return row.attemptId;
  }
  function verify(row: Record<string, unknown>) {
    const target = typeof row.id === 'string' ? targets.get(row.id) : undefined;
    if (
      !target ||
      row.bytes !== Buffer.byteLength(canonicalJson(target.body)) ||
      row.response !== digest(target.body) ||
      digest(row.sources) !== digest(target.body.sources.map(source => source.id))
    )
      throw new Error('Recall does not match the frozen memory');
    return { parent: target.parent, attemptId: caller(row) };
  }
  return { snapshot, targets, caller, verify };
}

/** Owner-only. The caller obtains the digest from the verified run manifest. */
export function readMemoryCatalog(
  blobs: BlobStore,
  role: string,
  identity: string,
  archive?: Pick<RunArchive, 'hasAttempt'>,
) {
  const { snapshot, targets, verify } = openCatalog(blobs, role, identity, archive);
  const entries = snapshot.entries.map((entry, index) => ({
    id: `M${index + 1}`,
    entry,
    excerpt: brief(entry.summary),
    reads: 0,
    firstRead: 0,
    materials: Object.entries(snapshot.materials ?? {}).flatMap(([id, material]) =>
      targets.get(id)?.parent === `M${index + 1}`
        ? [
            {
              id,
              port: material.port,
              text: material.text,
              ...(material.counterexample && { counterexample: material.counterexample }),
              reads: 0,
            },
          ]
        : [],
    ),
    attempts: new Set<string>(),
  }));
  let position = 0;
  const complete = readEvents(join(blobs.dataDir, 'memory-recall.jsonl'), row => {
    if (row.role !== role || row.snapshot !== identity || row.event !== 'recall') return;
    const { parent, attemptId } = verify(row);
    const item = entries.find(entry => entry.id === parent)!;
    const material = item.materials.find(material => material.id === row.id);
    if (material) material.reads++;
    item.attempts.add(attemptId);
    position++;
    if (!item.reads) item.firstRead = position;
    item.reads++;
  });
  return { entries, scope: snapshot.scope, partial: !complete };
}

/** Best effort counters only. No raw row, provider response or document text leaves the reader. */
export function readMemoryActivity(
  directory: string,
  manifest: MemoryManifest,
  catalog: 'selected' | 'inherited' = 'selected',
  evidence?: { blobs: BlobStore; archive: Pick<RunArchive, 'hasAttempt'> },
): MemoryActivity {
  const roles = new Map<string, RoleActivity>();
  for (const role of Object.keys(manifest.snapshots)) {
    roles.set(role, {
      ...(catalog === 'inherited' ? { inherited: true } : {}),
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
  const readers = new Map<string, ReturnType<typeof openCatalog>>();
  const audit = readEvents(join(directory, 'memory-recall.jsonl'), row => {
    if (typeof row.role !== 'string' || row.snapshot !== manifest.snapshots[row.role]) return;
    const role = roles.get(row.role);
    if (!role) return;
    if (typeof row.attemptId !== 'string' || !row.attemptId)
      throw new Error('Missing memory attempt');
    if (evidence) {
      let reader = readers.get(row.role);
      if (!reader) {
        reader = openCatalog(
          evidence.blobs,
          row.role,
          manifest.snapshots[row.role]!,
          evidence.archive,
        );
        readers.set(row.role, reader);
      }
      if (row.event === 'recall') reader.verify(row);
      else reader.caller(row);
    }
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
  // A state fork carries a verified snapshot. Only its reads and feedback are new.
  const partial =
    !events || !audit || [...roles.values()].some(role => !role.inherited && !role.selection);
  return { partial, roles: Object.fromEntries(roles) };
}
