import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import type { DevelopmentEvidence } from '../memory.js';
import { fields, type MemoryPolicy, memoryName, memoryTopics, strategyIds } from './policy.js';

/** Observed implementation features, never an assertion that a feature caused the result. */
export interface StrategyEvidence {
  readonly candidateDigest: string;
  readonly generatorEnvelopeDigest: string;
  readonly evalSpecDigest: string;
  readonly strategies: readonly string[];
  /** Automatic feedback is for one report. Custom projections may aggregate several. */
  readonly measurement?: {
    readonly hardPassed: boolean;
    readonly metric: string;
    readonly direction: 'maximize' | 'minimize';
    readonly value?: number;
  };
}

export interface MemorySelection {
  readonly workflow: string;
  readonly role: string;
  readonly topics: readonly string[];
}

export interface MemoryObservation extends MemorySelection, Omit<DevelopmentEvidence, 'project'> {
  readonly summary: string;
  readonly taskDigest?: string;
  readonly attemptId?: string;
  readonly implementation?: StrategyEvidence;
}

export interface FeedbackDocument extends DevelopmentEvidence, MemoryObservation {
  readonly kind: 'fact' | 'correction';
  readonly supersedes?: string;
}

export interface SourcedFeedback {
  readonly id: string;
  readonly document: FeedbackDocument;
}

export interface DevelopmentExport {
  readonly partition: 'development';
  readonly documents: readonly SourcedFeedback[];
  readonly evidenceRunIds: readonly string[];
  readonly digest: string;
}

export function developmentExport(documents: readonly SourcedFeedback[]): DevelopmentExport {
  // Stream the canonical array so large projects need no second copy of the entire history.
  const hash = createHash('sha256').update('[');
  const runs = new Set<string>();
  for (const [index, item] of documents.entries()) {
    if (index) hash.update(',');
    hash.update(canonicalJson(item));
    runs.add(item.document.runId);
  }
  return {
    partition: 'development',
    evidenceRunIds: [...runs],
    documents,
    digest: hash.update(']').digest('hex'),
  };
}

export interface Retention extends SourcedFeedback {
  readonly provider: string | null;
  readonly state: 'local' | 'queued' | 'pending' | 'submitted' | 'unknown' | 'completed';
  readonly operation: string | null;
}

export interface EligibleFeedback extends Omit<Retention, 'document'> {
  readonly kind: FeedbackDocument['kind'];
  read(): SourcedFeedback;
}

const digestPattern = /^[a-f0-9]{64}$/;

function implementationOf(
  policy: MemoryPolicy,
  input: MemoryObservation,
): StrategyEvidence | undefined {
  const value = input.implementation;
  if (value === undefined) return;
  if (
    input.workflow !== 'compiler-opt' ||
    input.role !== 'generate' ||
    !input.attemptId ||
    !fields(value, [
      'candidateDigest',
      'generatorEnvelopeDigest',
      'evalSpecDigest',
      'strategies',
      'measurement',
    ]) ||
    ![value.candidateDigest, value.generatorEnvelopeDigest, value.evalSpecDigest].every(
      id => typeof id === 'string' && digestPattern.test(id),
    )
  )
    throw new Error('Invalid compiler strategy attribution');
  const result = value.measurement;
  if (
    result !== undefined &&
    (!fields(result, ['hardPassed', 'metric', 'direction', 'value']) ||
      typeof result.hardPassed !== 'boolean' ||
      typeof result.metric !== 'string' ||
      !/^[a-zA-Z0-9_.-]{1,64}$/.test(result.metric) ||
      !['maximize', 'minimize'].includes(result.direction) ||
      (result.value !== undefined && !Number.isFinite(result.value)))
  )
    throw new Error('Invalid compiler strategy measurement');
  return { ...value, strategies: strategyIds(value.strategies, policy.strategyMetrics ?? []) };
}

const validText = (text: string, limit: number) =>
  typeof text === 'string' &&
  !!text.trim() &&
  !text.includes('\0') &&
  Buffer.byteLength(text) <= limit;

function projectDocument(
  policy: MemoryPolicy,
  input: MemoryObservation,
  supersedes?: string,
): FeedbackDocument {
  const { workflow, role, runId, partition, reportDigest, summary, fact, taskDigest, attemptId } =
    input;
  if (
    partition !== 'development' ||
    ('project' in input && input.project !== policy.project) ||
    !memoryName(workflow) ||
    !memoryName(role) ||
    !validText(runId, 160) ||
    !validText(summary, 512) ||
    !validText(fact, 4096) ||
    typeof reportDigest !== 'string' ||
    !digestPattern.test(reportDigest) ||
    (taskDigest !== undefined &&
      (typeof taskDigest !== 'string' || !digestPattern.test(taskDigest))) ||
    (attemptId !== undefined && !validText(attemptId, 160))
  ) {
    throw new Error('Invalid development feedback');
  }
  const implementation = implementationOf(policy, input);
  return {
    project: policy.project,
    workflow,
    role,
    topics: memoryTopics(input.topics, policy.topics),
    partition,
    runId,
    reportDigest,
    summary,
    fact,
    ...(implementation === undefined ? {} : { implementation }),
    ...(taskDigest === undefined ? {} : { taskDigest }),
    ...(attemptId === undefined ? {} : { attemptId }),
    ...(supersedes === undefined ? { kind: 'fact' } : { kind: 'correction', supersedes }),
  };
}

const documentId = (body: string) => createHash('sha256').update(body).digest('hex');

function readRow(row: Record<string, unknown>, project: string): Retention {
  // append writes canonical JSON. Authenticate those exact bytes without re-encoding the object.
  const body = String(row.body);
  const document: FeedbackDocument = JSON.parse(body);
  if (
    document.project !== project ||
    document.partition !== 'development' ||
    documentId(body) !== row.id
  ) {
    throw new Error('Invalid development document');
  }
  return {
    id: row.id as string,
    document,
    provider: row.provider as string | null,
    state: row.state as Retention['state'],
    operation: row.operation as string | null,
  };
}

/** A private append-only feedback log. No execution authority or checkpoint state. */
export class FeedbackLedger {
  private readonly db: DatabaseSync;

  constructor(private readonly policy: MemoryPolicy) {
    const { directory, project } = policy;
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const info = lstatSync(directory);
    const path = join(directory, 'memory.sqlite');
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      (file && (!file.isFile() || file.uid !== info.uid || file.nlink !== 1))
    ) {
      throw new Error('Project memory requires a private owner directory');
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      this.transaction(() => {
        if (!this.db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
          this.db.exec(`
            CREATE TABLE owner (version INTEGER PRIMARY KEY, project TEXT NOT NULL);
            CREATE TABLE feedback (
              seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, event TEXT UNIQUE NOT NULL,
              workflow TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL,
              retired TEXT, provider TEXT, state TEXT NOT NULL, operation TEXT);
            CREATE INDEX active ON feedback(workflow,role,retired,seq);
            CREATE TABLE runs (id TEXT PRIMARY KEY, binding TEXT NOT NULL, snapshots TEXT NOT NULL);
          `);
          this.db.prepare('INSERT INTO owner VALUES(1,?)').run(project);
        }
        if (this.db.prepare('SELECT project FROM owner WHERE version=1').get()?.project !== project)
          throw new Error('Wrong memory project or version');
        // Index only the current format. Local reads stop as soon as the catalog is full.
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS feedback_kind
            ON feedback(workflow,role,json_extract(body,'$.kind'),seq DESC) WHERE retired IS NULL;
          CREATE INDEX IF NOT EXISTS feedback_task
            ON feedback(workflow,role,json_extract(body,'$.kind'),json_extract(body,'$.taskDigest'),seq DESC)
            WHERE retired IS NULL;
          CREATE INDEX IF NOT EXISTS feedback_topics
            ON feedback(workflow,role,json_extract(body,'$.topics')) WHERE retired IS NULL;
        `);
      });
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  transaction<T>(body: (database: DatabaseSync) => T, mode: 'read' | 'write' = 'write'): T {
    this.db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const value = body(this.db);
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  document(id: string) {
    const row = this.db.prepare('SELECT * FROM feedback WHERE id=?').get(id);
    if (!row) throw new Error('Unknown feedback document');
    return this.validate(row);
  }

  private validate(row: Record<string, unknown>) {
    const item = readRow(row, this.policy.project);
    memoryTopics(item.document.topics, this.policy.topics);
    implementationOf(this.policy, item.document);
    const retired: { correction: string } | { reason: string } | null =
      row.retired === null ? null : JSON.parse(String(row.retired));
    return { ...item, retired };
  }

  retentionCounts() {
    const counts = { local: 0, queued: 0, pending: 0, submitted: 0, unknown: 0, completed: 0 };
    const rows = this.db.prepare(
      'SELECT state, count(*) AS total FROM feedback WHERE retired IS NULL GROUP BY state',
    );
    for (const row of rows.iterate()) {
      const state = String(row.state);
      if (!Object.hasOwn(counts, state)) throw new Error('Unknown transfer state');
      counts[state as Retention['state']] = Number(row.total);
    }
    return counts;
  }

  // A retired development example is still a seen example.
  assertUnseen(tasks: readonly string[], specifications: readonly string[]) {
    const overlap = this.db
      .prepare(`SELECT 1 FROM feedback WHERE
        json_extract(body,'$.taskDigest') IN (SELECT value FROM json_each(?)) OR
        json_extract(body,'$.implementation.evalSpecDigest') IN (SELECT value FROM json_each(?))
        LIMIT 1`)
      .get(canonicalJson(tasks), canonicalJson(specifications));
    if (overlap) throw new Error('Holdout overlaps development evidence');
  }

  append(
    input: MemoryObservation,
    provider?: string,
    supersedes?: string,
  ): Pick<Retention, 'id' | 'state'> {
    const document = projectDocument(this.policy, input, supersedes);
    const body = canonicalJson(document);
    const id = documentId(body);
    const { workflow, role, runId, reportDigest, attemptId } = document;
    const event = digest([workflow, role, runId, attemptId ?? reportDigest, supersedes ?? null]);
    return this.transaction(() => {
      const prior = this.db.prepare('SELECT id, state FROM feedback WHERE event=?').get(event);
      if (prior) {
        if (prior.id !== id) throw new Error('Conflicting feedback for the same event');
        return { id, state: prior.state as Retention['state'] };
      }
      if (supersedes) this.retire(supersedes, { correction: id });
      this.db
        .prepare(`INSERT INTO feedback(id,event,workflow,role,body,provider,state)
        VALUES (?,?,?,?,?,?,?)`)
        .run(id, event, workflow, role, body, provider ?? null, provider ? 'queued' : 'local');
      return { id, state: provider ? 'queued' : 'local' };
    });
  }

  private retire(id: string, value: Record<string, string>) {
    const change = this.db
      .prepare('UPDATE feedback SET retired=? WHERE id=? AND retired IS NULL')
      .run(canonicalJson(value), id);
    if (change.changes !== 1) throw new Error('Unknown or retired feedback');
  }

  retract(id: string, reason: string) {
    if (!validText(reason, 512)) throw new Error('Missing retraction reason');
    this.document(id);
    const current = this.db.prepare('SELECT retired FROM feedback WHERE id=?').get(id);
    if (current?.retired !== canonicalJson({ reason })) this.retire(id, { reason });
  }

  private matching(selection: MemorySelection, excludeRun: string, includeBody = false) {
    const topics = memoryTopics(selection.topics, this.policy.topics);
    const query = `
      SELECT id, provider, operation, state, ${includeBody ? 'body, retired,' : ''}
        json_extract(body,'$.kind') AS kind,
        (SELECT count(*) FROM json_each(body,'$.topics')
          WHERE value IN (SELECT value FROM json_each($requested))) AS overlap
      FROM feedback
      WHERE workflow=$workflow AND role=$role AND retired IS NULL
        AND json_extract(body,'$.runId') <> $exclude AND overlap > 0
        AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.topics')
          WHERE value NOT IN (SELECT value FROM json_each($allowed)))
        AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.implementation.strategies')
          WHERE value NOT IN (SELECT value FROM json_each($strategies)))
    `;
    const params = {
      $workflow: selection.workflow,
      $role: selection.role,
      $requested: canonicalJson(topics),
      $allowed: canonicalJson(this.policy.topics),
      $strategies: canonicalJson(this.policy.strategyMetrics ?? []),
      $exclude: excludeRun,
    };
    const read = (id: string, row?: Record<string, unknown>) => {
      const { document } = row ? this.validate(row) : this.document(id);
      if (
        document.workflow !== selection.workflow ||
        document.role !== selection.role ||
        document.runId === excludeRun ||
        !document.topics.some(topic => topics.includes(topic))
      ) {
        throw new Error('Feedback scope mismatch');
      }
      return { id, document };
    };
    return { query, params, read };
  }

  // This upper bound is safe even if some documents are excluded by run or strategy.
  private maximumOverlap(selection: MemorySelection) {
    const sets = this.db
      .prepare(`
      SELECT DISTINCT json_extract(body,'$.topics') AS topics FROM feedback
      WHERE workflow=? AND role=? AND retired IS NULL
    `)
      .iterate(selection.workflow, selection.role);
    let maximum = 0;
    for (const row of sets) {
      const topics: string[] = JSON.parse(String(row.topics));
      if (!topics.every(topic => this.policy.topics.includes(topic))) continue;
      const overlap = topics.filter(topic => selection.topics.includes(topic)).length;
      maximum = Math.max(maximum, overlap);
      if (maximum === selection.topics.length) break;
    }
    return maximum;
  }

  /** Within each priority tier, a match at the upper bound outranks all older rows. */
  *local(selection: MemorySelection, excludeRun: string, taskDigest?: string) {
    const { query, params, read } = this.matching(selection, excludeRun);
    const maximum = this.maximumOverlap(selection);
    if (!maximum) return;
    for (const kind of ['correction', 'fact']) {
      for (const operator of taskDigest ? ['=', 'IS NOT'] : ['IS NOT']) {
        const rows = this.db
          .prepare(`${query}
          AND json_extract(body,'$.kind')=$kind
          AND json_extract(body,'$.taskDigest') ${operator} $task
          ORDER BY seq DESC
        `)
          .iterate({ ...params, $kind: kind, $task: taskDigest ?? '' });
        const partial: { id: string; overlap: number }[] = [];
        for (const row of rows) {
          const id = String(row.id);
          if (row.overlap === maximum) yield read(id);
          else partial.push({ id, overlap: Number(row.overlap) });
        }
        for (const row of partial.sort((left, right) => right.overlap - left.overlap))
          yield read(row.id);
      }
    }
  }

  // A regular export uses topic overlap. A nomination is restricted to the exact context.
  *development(
    selection: MemorySelection,
    exact?: { strategy?: string },
  ): Generator<SourcedFeedback> {
    const { query, params, read } = this.matching(selection, '', true);
    const policy = exact ? "AND json_extract(body,'$.topics') = $requested" : '';
    const strategy = exact?.strategy
      ? "AND $strategy IN (SELECT value FROM json_each(body,'$.implementation.strategies'))"
      : '';
    const rows = this.db
      .prepare(`${query} ${policy} ${strategy} ORDER BY overlap DESC,seq DESC`)
      .iterate({ ...params, ...(exact?.strategy ? { $strategy: exact.strategy } : {}) });
    for (const row of rows) yield read(String(row.id), row);
  }

  // Semantic ranking needs all matching identities at the same cut.
  active(selection: MemorySelection, excludeRun = '', taskDigest?: string): EligibleFeedback[] {
    const { query, params, read } = this.matching(selection, excludeRun);
    const rows = this.db
      .prepare(`${query}
      ORDER BY coalesce(json_extract(body,'$.taskDigest') = $task,0) DESC, overlap DESC, seq DESC
    `)
      .all({ ...params, $task: taskDigest ?? null });
    return rows.map(row => {
      const id = String(row.id);
      return {
        id,
        kind: row.kind as FeedbackDocument['kind'],
        provider: row.provider as string | null,
        operation: row.operation as string | null,
        state: row.state as Retention['state'],
        read: () => read(id),
      };
    });
  }

  claim(id: string, provider: string) {
    return (
      this.db
        .prepare(`UPDATE feedback SET state='pending'
      WHERE id=? AND provider=? AND state='queued' AND retired IS NULL`)
        .run(id, provider).changes === 1
    );
  }

  finish(id: string, state: 'unknown' | 'completed' | 'submitted', operation?: string) {
    if (
      this.db
        .prepare("UPDATE feedback SET state=?,operation=? WHERE id=? AND state='pending'")
        .run(state, operation ?? null, id).changes !== 1
    )
      throw new Error('Memory transfer requires reconciliation');
  }

  confirm(id: string, operation: string, state: 'unknown' | 'completed') {
    this.db
      .prepare("UPDATE feedback SET state=? WHERE id=? AND state='submitted' AND operation=?")
      .run(state, id, operation);
  }

  frozen(id: string, binding: string): string | undefined {
    const row = this.db.prepare('SELECT binding,snapshots FROM runs WHERE id=?').get(id);
    if (!row) return undefined;
    if (row.binding !== binding) throw new Error('Memory run binding conflict');
    return String(row.snapshots);
  }

  commit(id: string, binding: string, snapshots: string): string {
    this.db.prepare('INSERT OR IGNORE INTO runs VALUES (?,?,?)').run(id, binding, snapshots);
    return this.frozen(id, binding)!;
  }
}
