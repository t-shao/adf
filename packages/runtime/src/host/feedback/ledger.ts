import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { assertDevelopment, initializeSamples } from '../rsi/samples.js';
import {
  attemptContext,
  comparisonGroup,
  type FeedbackDocument,
  implementationOf,
  type MemoryObservation,
  type MemorySelection,
  projectDocument,
  type SourcedFeedback,
} from './evidence.js';
import { type ArchiveMaterial, checkedMaterial, type RegisteredReplay } from './materials.js';
import {
  evaluationGrants,
  type FeedbackPolicy,
  fields,
  grantedPorts,
  isDigest,
  memoryTopics,
  sourcePorts,
  validText,
} from './scope.js';

export interface Retention extends SourcedFeedback {
  readonly provider: string | null;
  readonly state: 'local' | 'queued' | 'pending' | 'submitted' | 'unknown' | 'completed';
  readonly operation: string | null;
}

export interface SubmittedFeedback {
  readonly id: string;
  readonly operation: string;
}

/** Owner attestation after independently checking this document at the original destination. */
export interface TransferResolution {
  readonly providerId: string;
  readonly state: 'local' | 'completed';
  readonly evidenceDigest: string;
}

function unresolved(state: unknown) {
  return state === 'pending' || state === 'submitted' || state === 'unknown';
}

function isResolution(value: unknown): value is TransferResolution {
  return (
    fields(value, ['providerId', 'state', 'evidenceDigest']) &&
    typeof value.providerId === 'string' &&
    (value.state === 'local' || value.state === 'completed') &&
    isDigest(value.evidenceDigest)
  );
}

const documentId = (body: string) => createHash('sha256').update(body).digest('hex');

function matchesMaterials(
  stored: ArchiveMaterial[] | null,
  materials: readonly ArchiveMaterial[],
  replay?: RegisteredReplay,
) {
  if (canonicalJson(stored) === canonicalJson(materials)) return true;
  if (!replay || stored?.length !== 1) return false;
  const { candidate } = replay;
  const original = materials.find(
    item =>
      item.port === candidate.port &&
      item.attemptId === candidate.attemptId &&
      item.digest === candidate.digest,
  );
  return original !== undefined && canonicalJson(stored[0]) === canonicalJson(original);
}

function legacySpec(document: FeedbackDocument) {
  if (
    document.contractDigest ||
    document.trial ||
    document.workflow !== 'compiler-opt' ||
    document.role !== 'generate'
  )
    return;
  return / EvalSpec ([0-9a-f]{64}), generator envelope [0-9a-f]{64}\.$/.exec(document.fact)?.[1];
}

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

  constructor(
    private readonly policy: FeedbackPolicy & { readonly directory: string },
    readonly readOnly = false,
  ) {
    const { directory, project } = policy;
    if (!readOnly) mkdirSync(directory, { mode: 0o700, recursive: true });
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
    this.db = new DatabaseSync(path, { readOnly });
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      if (readOnly) {
        if (this.db.prepare('SELECT project FROM owner WHERE version=1').get()?.project !== project)
          throw new Error('Wrong memory project or version');
        return;
      }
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
          CREATE INDEX IF NOT EXISTS feedback_identity ON feedback(json_extract(body,'$.taskDigest'));
          CREATE INDEX IF NOT EXISTS feedback_task
            ON feedback(workflow,role,json_extract(body,'$.kind'),json_extract(body,'$.taskDigest'),seq DESC)
            WHERE retired IS NULL;
          CREATE INDEX IF NOT EXISTS feedback_transfer
            ON feedback(workflow,role,provider,state,seq DESC) WHERE retired IS NULL;
          CREATE INDEX IF NOT EXISTS feedback_topics
            ON feedback(workflow,role,json_extract(body,'$.topics')) WHERE retired IS NULL;
          CREATE TABLE IF NOT EXISTS feedback_inputs (task TEXT PRIMARY KEY, source TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS feedback_source ON feedback_inputs(source);
          CREATE TABLE IF NOT EXISTS feedback_materials (id TEXT PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_manifests (id TEXT PRIMARY KEY, proof TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS feedback_eval_specs (id TEXT PRIMARY KEY, spec TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS feedback_eval_spec ON feedback_eval_specs(spec);
          CREATE TABLE IF NOT EXISTS feedback_reconciliations (
            id TEXT PRIMARY KEY, providerId TEXT NOT NULL, previous TEXT NOT NULL,
            state TEXT NOT NULL, evidenceDigest TEXT NOT NULL);
        `);
        if (
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rsi_events'")
            .get()
        )
          initializeSamples(this.db);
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
    attemptContext(this.policy, item.document);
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

  // Untagged reports keep their original v1 bytes, even for older readers and replays.
  evaluationSpec(id: string) {
    const row = this.db.prepare('SELECT spec FROM feedback_eval_specs WHERE id=?').get(id);
    return row && String(row.spec);
  }

  // Empty is not a valid digest. It records exposure when a source has not arrived yet.
  private linkInput(task: string, source?: string) {
    const prior = this.db.prepare('SELECT source FROM feedback_inputs WHERE task=?').get(task);
    if (!prior) {
      this.db.prepare('INSERT INTO feedback_inputs VALUES (?,?)').run(task, source ?? '');
      return;
    }
    if (!source || prior.source === source) return;
    if (prior.source !== '') throw new Error('Conflicting development entry');
    this.db.prepare('UPDATE feedback_inputs SET source=? WHERE task=?').run(source, task);
  }

  /** A development dispatch exposes its input even when the worker never reports a fact. */
  developmentInput(
    task: string | undefined,
    source: string | undefined,
    specs: readonly string[] = [],
  ) {
    this.transaction(() => {
      assertDevelopment(this.db, task, source);
      if (task) this.linkInput(task, source);
      // Exposure has no feedback document. Reserve a stable, domain-separated identity.
      for (const spec of new Set(specs)) {
        assertDevelopment(this.db, task, source, spec);
        this.db
          .prepare('INSERT OR IGNORE INTO feedback_eval_specs VALUES (?,?)')
          .run(digest(['development-eval-spec', spec]), spec);
      }
    });
  }

  // A retired development example is still a seen example.
  overlaps(tasks: readonly string[], specifications: readonly string[]) {
    // Older read-only projects have no entry index. Opening for a write adds it without
    // rewriting documents. The caller still owns semantic train/holdout separation.
    if (
      !this.readOnly ||
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feedback_inputs'")
        .get()
    ) {
      const seen = this.db
        .prepare(
          `SELECT 1 FROM feedback_inputs WHERE source IN (SELECT value FROM json_each($tasks))
          OR task IN (SELECT value FROM json_each($tasks)) LIMIT 1`,
        )
        .get({ $tasks: canonicalJson(tasks) });
      if (seen) return true;
    }
    // Untagged v1 reports only recorded the specification in their fixed fact suffix.
    // This fallback can veto a holdout, never qualify a strategy.
    const overlap = this.db
      .prepare(`SELECT 1 FROM feedback_eval_specs WHERE spec IN (SELECT value FROM json_each($specs))
        UNION ALL SELECT 1 FROM feedback WHERE
        json_extract(body,'$.taskDigest') IN (SELECT value FROM json_each($tasks)) OR
        json_extract(body,'$.implementation.evalSpecDigest') IN (SELECT value FROM json_each($specs)) OR
        (workflow='compiler-opt' AND role='generate' AND json_extract(body,'$.kind')='fact'
          AND json_extract(body,'$.attemptId') IS NOT NULL AND json_extract(body,'$.implementation') IS NULL
          AND json_extract(body,'$.contractDigest') IS NULL AND json_extract(body,'$.trial') IS NULL
          AND EXISTS (SELECT 1 FROM json_each($specs) AS spec
            WHERE instr(json_extract(body,'$.fact'), ' EvalSpec ' || spec.value || ', generator envelope ')>0))
        LIMIT 1`)
      .get({ $tasks: canonicalJson(tasks), $specs: canonicalJson(specifications) });
    return Boolean(overlap);
  }

  append(
    input: MemoryObservation,
    provider?: string,
    supersedes?: string,
    materials?: readonly ArchiveMaterial[],
  ): Pick<Retention, 'id' | 'state'> {
    return this.transaction(() => this.appendEntry(input, provider, supersedes, materials));
  }

  appendBatch(
    entries: readonly {
      input: MemoryObservation;
      materials?: readonly ArchiveMaterial[];
      replay?: RegisteredReplay;
    }[],
    provider?: string,
  ) {
    return this.transaction(() =>
      entries.map(({ input, materials, replay }) =>
        this.appendEntry(input, provider, undefined, materials, replay),
      ),
    );
  }

  private appendEntry(
    input: MemoryObservation,
    provider?: string,
    supersedes?: string,
    materials?: readonly ArchiveMaterial[],
    replay?: RegisteredReplay,
  ): Pick<Retention, 'id' | 'state'> {
    const document = projectDocument(this.policy, input, supersedes);
    const spec = document.implementation ? undefined : input.evalSpecDigest;
    const body = canonicalJson(document);
    const id = documentId(body);
    const { workflow, role, runId, reportDigest, attemptId } = document;
    const proof = attemptId && input.manifestDigest && digest([id, input.manifestDigest]);
    const event = digest([workflow, role, runId, attemptId ?? reportDigest, supersedes ?? null]);
    assertDevelopment(
      this.db,
      document.taskDigest,
      input.sourceDigest,
      input.evalSpecDigest ?? document.implementation?.evalSpecDigest ?? legacySpec(document),
    );
    if (input.sourceDigest && document.taskDigest)
      this.linkInput(document.taskDigest, input.sourceDigest);
    const prior = this.db.prepare('SELECT id, state FROM feedback WHERE event=?').get(event);
    if (prior) {
      const storedId = String(prior.id);
      // Never backfill an old event from an archive presented on replay.
      const replayProof =
        attemptId && input.manifestDigest && digest([storedId, input.manifestDigest]);
      let pinnedReplay = false;
      if (replayProof) {
        const pinned = this.db
          .prepare('SELECT proof FROM feedback_manifests WHERE id=?')
          .get(storedId);
        if (pinned && pinned.proof !== replayProof)
          throw new Error('Conflicting feedback manifest');
        pinnedReplay = Boolean(pinned);
      }
      const compatibility = pinnedReplay ? replay : undefined;
      if (storedId !== id) {
        const previousFact = compatibility?.previousFact;
        if (
          !previousFact ||
          documentId(canonicalJson({ ...document, fact: previousFact })) !== storedId
        )
          throw new Error('Conflicting feedback for the same event');
      }
      if (materials && !matchesMaterials(this.materials(storedId), materials, compatibility))
        throw new Error('Conflicting archive materials for the same event');
      const stored = this.evaluationSpec(storedId);
      if (stored !== spec && (stored !== undefined || legacySpec(document) !== spec))
        throw new Error('Conflicting feedback evaluation specification');
      return { id: storedId, state: prior.state as Retention['state'] };
    }
    if (supersedes) this.retire(supersedes, { correction: id });
    this.db
      .prepare(`INSERT INTO feedback(id,event,workflow,role,body,provider,state)
        VALUES (?,?,?,?,?,?,?)`)
      .run(id, event, workflow, role, body, provider ?? null, provider ? 'queued' : 'local');
    if (materials?.length) {
      const data = canonicalJson(materials);
      this.db
        .prepare('INSERT INTO feedback_materials VALUES (?,?,?)')
        .run(id, data, digest([id, data]));
    }
    if (proof) this.db.prepare('INSERT INTO feedback_manifests VALUES (?,?)').run(id, proof);
    if (spec) this.db.prepare('INSERT INTO feedback_eval_specs VALUES (?,?)').run(id, spec);
    return { id, state: provider ? 'queued' : 'local' };
  }

  /** Optional local copies for authorized Recall, excluded from export and provider documents.
   * A damaged supplement disables its links. Never reconstruct it from a different attempt. */
  materials(id: string): ArchiveMaterial[] | null {
    const row = this.db.prepare('SELECT body,digest FROM feedback_materials WHERE id=?').get(id);
    if (!row) return [];
    if (typeof row.body !== 'string' || digest([id, row.body]) !== row.digest) return null;
    try {
      const items: ArchiveMaterial[] = JSON.parse(row.body);
      sourcePorts(items.map(item => item.port));
      return items.map(checkedMaterial);
    } catch {
      return null;
    }
  }

  private retire(id: string, value: Record<string, string>) {
    const change = this.db
      .prepare('UPDATE feedback SET retired=? WHERE id=? AND retired IS NULL')
      .run(canonicalJson(value), id);
    if (change.changes !== 1) throw new Error('Unknown or retired feedback');
  }

  retract(id: string, reason: string) {
    if (!validText(reason, 512)) throw new Error('Missing retraction reason');
    this.transaction(() => {
      const { retired } = this.document(id);
      if (retired && 'reason' in retired && retired.reason === reason) return;
      this.retire(id, { reason });
    });
  }

  private matching(
    selection: MemorySelection,
    excludeRun: string,
    includeBody = false,
    through = Number.MAX_SAFE_INTEGER,
  ) {
    const topics = memoryTopics(selection.topics, this.policy.topics);
    const query = `
      SELECT id, seq, provider, operation, state, ${includeBody ? 'body, retired,' : ''}
        json_extract(body,'$.kind') AS kind,
        (SELECT count(*) FROM json_each(body,'$.topics')
          WHERE value IN (SELECT value FROM json_each($requested))) AS overlap
      FROM feedback
      WHERE workflow=$workflow AND role=$role AND retired IS NULL AND seq <= $through
        AND json_extract(body,'$.contractDigest') IS $contract
        AND json_extract(body,'$.runId') <> $exclude AND overlap > 0
        AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.topics')
          WHERE value NOT IN (SELECT value FROM json_each($allowed)))
        AND ($notes OR json_type(body,'$.context.proposal') IS NULL)
        AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.context.metrics')
          WHERE key NOT IN (SELECT value FROM json_each($context)))
        AND NOT EXISTS (SELECT 1 FROM json_each(body,'$.implementation.strategies')
          WHERE value NOT IN (SELECT value FROM json_each($strategies)))
    `;
    const { context, strategyMetrics } = evaluationGrants(
      this.policy,
      selection.workflow,
      selection.role,
    );
    const params = {
      $workflow: selection.workflow,
      $role: selection.role,
      $contract: selection.contractDigest ?? null,
      $requested: canonicalJson(topics),
      $allowed: canonicalJson(this.policy.topics),
      $notes: context?.includeStrategy ? 1 : 0,
      $context: canonicalJson(context?.metrics ?? []),
      $strategies: canonicalJson(strategyMetrics ?? []),
      $exclude: excludeRun,
      $through: through,
    };
    const read = (id: string, row?: Record<string, unknown>) => {
      const { document } = row ? this.validate(row) : this.document(id);
      if (
        document.workflow !== selection.workflow ||
        document.role !== selection.role ||
        document.contractDigest !== selection.contractDigest ||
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
      WHERE workflow=? AND role=? AND retired IS NULL AND json_extract(body,'$.contractDigest') IS ?
    `)
      .iterate(selection.workflow, selection.role, selection.contractDigest ?? null);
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
  private *local(
    selection: MemorySelection & { taskDigest?: string },
    excludeRun: string,
    through: number,
    maximum: number,
  ) {
    const { taskDigest } = selection;
    const { query, params, read } = this.matching(selection, excludeRun, false, through);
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

  page(
    selection: MemorySelection & { sources?: readonly string[] },
    offset: number,
    limit: number,
    runId?: string,
  ) {
    const { query, params, read } = this.matching(selection, '', true);
    const scope = `${query} AND json_extract(body,'$.topics')=$requested
      AND ($run IS NULL OR json_extract(body,'$.runId')=$run)`;
    const args = { ...params, $run: runId ?? null };
    return this.transaction(() => {
      const ports =
        selection.sources &&
        sourcePorts(
          selection.sources,
          grantedPorts(this.policy, selection.workflow, selection.role),
        );
      const available =
        ports &&
        (!this.readOnly ||
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feedback_materials'")
            .get());
      const originals = (id: string) => {
        if (!ports || !available) return;
        const items = this.materials(id);
        if (!items) return null;
        const names = items.map(item => item.port).filter(port => ports.includes(port));
        return names.length ? names : undefined;
      };
      const total = Number(
        this.db.prepare(`SELECT count(*) AS total FROM (${scope})`).get(args)?.total,
      );
      const rows = this.db
        .prepare(`${scope} ORDER BY seq DESC LIMIT $limit OFFSET $offset`)
        .all({ ...args, $limit: limit, $offset: offset });
      return {
        total,
        records: rows.map(row => {
          const id = String(row.id);
          const materialPorts = originals(id);
          return {
            ...read(id, row),
            ...(materialPorts !== undefined && { materialPorts }),
            state: row.state as Retention['state'],
          };
        }),
      };
    }, 'read');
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
    const order = exact ? 'seq DESC' : 'overlap DESC,seq DESC';
    const rows = this.db
      .prepare(`${query} ${policy} ${strategy} ORDER BY ${order}`)
      .iterate({ ...params, ...(exact?.strategy ? { $strategy: exact.strategy } : {}) });
    for (const row of rows) yield read(String(row.id), row);
  }

  /** Pin one upper bound before provider I/O. Rows and hits are read lazily in a later
   * transaction, so intervening withdrawals also invalidate stale provider responses. */
  forRun<Scope extends MemorySelection & { taskDigest?: string }>(
    targets: readonly Scope[],
    runId: string,
    provider?: string,
  ) {
    return this.transaction(() => {
      const last = this.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM feedback').get()!;
      const through = Number(last.seq);
      return targets.map(scope => {
        const maximum = this.maximumOverlap(scope);
        const rows = maximum ? this.local(scope, runId, through, maximum) : [];
        if (!maximum || !provider) return { scope, rows };
        return {
          scope,
          rows,
          transfers: this.transfers(scope, runId, provider, through),
          lookup: this.confirmedSource(scope, runId, provider, through),
        };
      });
    }, 'read');
  }

  private transfers(selection: MemorySelection, runId: string, provider: string, through: number) {
    const { query, params } = this.matching(selection, runId, false, through);
    const match = `${query} AND provider=$provider`;
    const bindings = { ...params, $provider: provider };
    const ready = this.db.prepare(`${match} AND state='completed' LIMIT 1`).get(bindings);
    // Seek into older submissions by sequence. Keep five recent jobs and rotate five
    // others without materializing or counting the whole backlog on every run.
    const submitted = `${match} AND state='submitted'`;
    const jobs = this.db.prepare(`${submitted} ORDER BY seq DESC LIMIT 10`).all(bindings);
    if (jobs.length === 10) {
      const first = Number(this.db.prepare(`${submitted} ORDER BY seq LIMIT 1`).get(bindings)!.seq);
      const boundary = Number(jobs[4]!.seq);
      const pivot = first + (Number.parseInt(digest(runId).slice(0, 12), 16) % (boundary - first));
      const older = this.db
        .prepare(`${submitted} AND seq <= $pivot ORDER BY seq DESC LIMIT 5`)
        .all({ ...bindings, $pivot: pivot });
      jobs.splice(10 - older.length, older.length, ...older);
    }
    return {
      ready: !!ready,
      jobs: jobs.map(row => ({ id: String(row.id), operation: String(row.operation) })),
    };
  }

  private confirmedSource(
    selection: MemorySelection,
    runId: string,
    provider: string,
    through: number,
  ) {
    const { query, params, read } = this.matching(selection, runId, true, through);
    const find = this.db.prepare(
      `${query} AND id=$id AND provider=$provider AND state='completed'`,
    );
    return (id: string, comparison?: string) => {
      const row = find.get({ ...params, $provider: provider, $id: id });
      if (!row) return;
      const item = read(id, row);
      if (comparison !== undefined) {
        const { document } = item;
        const spec = document.implementation?.evalSpecDigest ?? this.evaluationSpec(id);
        if (
          comparisonGroup(document, spec) !== comparison ||
          canonicalJson(selection.topics) !== canonicalJson(document.topics)
        )
          return;
      }
      return item;
    };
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
    return (
      this.db
        .prepare("UPDATE feedback SET state=? WHERE id=? AND state='submitted' AND operation=?")
        .run(state, id, operation).changes === 1
    );
  }

  reconciliation(id: string) {
    const row = this.db
      .prepare(
        'SELECT providerId,previous,state,evidenceDigest FROM feedback_reconciliations WHERE id=?',
      )
      .get(id);
    if (!row) return;
    const { previous, ...resolution } = row;
    if (!unresolved(previous) || !isResolution(resolution))
      throw new Error('Invalid transfer reconciliation');
    return { ...resolution, previous } as const;
  }

  reconcile(id: string, provider: string | undefined, resolution: TransferResolution) {
    if (!provider || !isResolution(resolution) || resolution.providerId !== provider)
      throw new Error('Expected original memory provider and verified transfer outcome');
    const { state, evidenceDigest } = resolution;
    return this.transaction(() => {
      const item = this.document(id);
      if (item.retired || item.provider !== provider) throw new Error('Inactive memory transfer');
      const prior = this.reconciliation(id);
      if (
        prior &&
        prior.state === state &&
        prior.evidenceDigest === evidenceDigest &&
        prior.providerId === provider &&
        item.state === state
      )
        return state;
      if (prior || !unresolved(item.state)) throw new Error('Memory transfer is already resolved');
      this.db
        .prepare('INSERT INTO feedback_reconciliations VALUES (?,?,?,?,?)')
        .run(id, provider, item.state, state, evidenceDigest);
      this.db.prepare('UPDATE feedback SET state=? WHERE id=?').run(state, id);
      return state;
    });
  }

  snapshot(run: string, role: string, documentId: string) {
    const row = this.db
      .prepare(
        'SELECT snapshots,proof FROM runs JOIN feedback_manifests ON feedback_manifests.id=? WHERE runs.id=?',
      )
      .get(documentId, run);
    if (!row) throw new Error('Missing matching source manifest for development feedback');
    const snapshots: Record<string, unknown> = JSON.parse(String(row.snapshots));
    if (!Object.hasOwn(snapshots, role)) throw new Error('Missing development Memory role');
    return { snapshot: digest(snapshots[role]), proof: String(row.proof) };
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
