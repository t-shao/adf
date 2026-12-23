import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { type FeedbackDocument, MemoryHost, type readMemoryCatalog } from '@adf/runtime/host';
import type { RunCatalog } from '../analysis/catalog.js';
import type { Workspace } from '../workspace.js';
import { releases } from './releases.js';
import {
  feedbackSource,
  matches,
  ReportLinks,
  resolveScope,
  type Scope,
  type Source,
  sources,
} from './sources.js';
import type { Validations } from './validation.js';

type Reader = ReturnType<typeof MemoryHost.view>;
function record(
  project: Reader,
  scope: Scope,
  links: ReportLinks,
  { id, document, state, materialPorts }: ReturnType<Reader['records']>['records'][number],
) {
  const { kind, fact, summary, implementation } = document;
  const { source, previous } = feedbackSource(project, scope, document);
  return links.add(source, {
    id,
    kind,
    fact,
    summary,
    context: document.context,
    materialPorts,
    ...(previous && { previous }),
    ...(implementation
      ? { strategies: implementation.strategies, measurement: implementation.measurement }
      : {}),
    state,
    pending: state !== 'completed' && state !== 'local',
  });
}

type Index = Awaited<ReturnType<RunCatalog['memoryIndex']>>;
type Entry = ReturnType<typeof readMemoryCatalog>['entries'][number]['entry'];

function sourceLinks(entry: Entry, links: ReportLinks, visible?: Set<string>) {
  return entry.sources.map(source =>
    links.add(source, {
      summary: source.summary,
      ...(visible?.has(source.id) && { recordId: source.id }),
    }),
  );
}

async function readSnapshot(
  catalog: RunCatalog,
  run: string,
  { scope, owner }: Source,
  identity: string,
) {
  const snapshot = await catalog.memoryCatalog(run, scope.role, identity);
  const frozen = snapshot.scope;
  if (
    frozen.project !== owner.project ||
    frozen.workflow !== scope.workflow ||
    digest(frozen.topics) !== digest(scope.topics) ||
    frozen.sources?.some(port => !scope.sources?.includes(port))
  )
    throw new RpcFault('stale_conflict');
  return snapshot;
}

async function snapshot(catalog: RunCatalog, selection: Source, run: string, links: ReportLinks) {
  const { scope } = selection;
  const binding = catalog.binding(run);
  const { status, summary, inspection } = await catalog.inspect(binding, true);
  const memory = status.memory;
  const identity = memory?.roles[scope.role]?.digest;
  if (
    summary.profile !== scope.profile ||
    status.workflow !== scope.workflow ||
    inspection.memoryDomain !== digest([selection.owner.project, selection.owner.directory]) ||
    !identity ||
    !memory
  )
    throw new RpcFault('stale_conflict');
  const { partial, entries } = await readSnapshot(catalog, run, selection, identity);
  const verified = inspection.history?.partial ? [] : [...(inspection.sources ?? [])];
  const activity = status.memoryActivity;
  const readsByRole =
    activity && !activity.partial
      ? Object.fromEntries(
          Object.entries(activity.roles).map(([role, counts]) => [role, counts.reads]),
        )
      : undefined;
  return {
    runId: memory.runId,
    history: {
      run,
      readsByRole,
      partial,
      entries: entries.map(({ id, reads, entry, excerpt, firstRead, materials, attempts }) => ({
        materials,
        readRounds: verified
          .filter(([, source]) => attempts.has(source.producerAttemptId))
          .map(([round]) => round),
        id,
        reads,
        firstRead,
        kind: entry.kind,
        crossInput: entry.crossInput,
        summary: entry.summary,
        excerpt,
        context: entry.context,
        text: entry.text,
        suggestion: entry.suggestion,
        uncertainty: entry.uncertainty,
        sources: sourceLinks(entry, links),
      })),
    },
  };
}

export interface Appearance {
  run: string;
  entry: string;
  reads: number;
  partial: boolean;
}

export interface Insight {
  crossInput?: true | undefined;
  key: string;
  text: string;
  uncertainty: Entry['uncertainty'];
  sources: ReturnType<typeof sourceLinks>;
  appearances: Appearance[];
}

// A snapshot is historical. On the current page an inference must still have
// all its sources, in the same scope, with a confirmed write for each of them.
function sourceVerifier(project: Reader, scope: Scope) {
  const checked = new Map<
    string,
    Pick<FeedbackDocument, 'runId' | 'reportDigest' | 'attemptId'> | null
  >();
  return (source: Entry['sources'][number]) => {
    if (!checked.has(source.id)) {
      const { document, retired, state } = project.inspect(source.id);
      const current = !retired && state === 'completed' && matches(scope, document);
      const { runId, reportDigest, attemptId } = document;
      checked.set(
        source.id,
        current ? { runId, reportDigest, ...(attemptId && { attemptId }) } : null,
      );
    }
    const record = checked.get(source.id);
    return (
      record &&
      record.runId === source.runId &&
      record.reportDigest === source.reportDigest &&
      record.attemptId === source.attemptId
    );
  };
}

function collectInsight(
  insights: Map<string, Insight>,
  entry: Entry,
  appearance: Appearance,
  active: ReturnType<typeof sourceVerifier>,
  links: ReportLinks,
  visible: Set<string>,
) {
  const advice = entry.kind === 'suggestion' ? entry : entry.suggestion;
  if (!advice || !entry.sources.length || !entry.sources.every(active)) return;
  const { text, uncertainty } = advice;
  const key = digest([
    text,
    uncertainty ?? 'unknown',
    ...(entry.crossInput ? ['cross-input'] : []),
    entry.sources.map(source => source.id).sort(),
  ]);
  const known = insights.get(key);
  if (known) {
    known.appearances.push(appearance);
    return;
  }
  insights.set(key, {
    key,
    text,
    uncertainty,
    crossInput: entry.crossInput,
    sources: sourceLinks(entry, links, visible),
    appearances: [appearance],
  });
}

async function recentActivity(
  catalog: RunCatalog,
  selection: Source,
  project: Reader,
  index: Index,
  links: ReportLinks,
  visible: Set<string>,
) {
  const { scope } = selection;
  const recent = index.snapshots
    .filter(
      item =>
        item.profile === scope.profile &&
        item.workflow === scope.workflow &&
        item.roles[scope.role],
    )
    .slice(0, 8);
  const insights = new Map<string, Insight>();
  const uses: Record<string, Appearance[]> = {};
  const active = sourceVerifier(project, scope);
  let incomplete = false;
  for (const { run, roles } of recent) {
    const role = roles[scope.role]!;
    if (!role.entries) continue;
    if (!role.digest) {
      incomplete = true;
      continue;
    }
    try {
      const { entries, partial } = await readSnapshot(catalog, run, selection, role.digest);
      for (const { id, entry, reads } of entries) {
        const appearance = { run, entry: id, reads, partial };
        const source = entry.sources[0];
        // Opening a multi-source inference does not count as reading each underlying fact.
        if (entry.kind !== 'suggestion' && source && visible.has(source.id)) {
          const history = uses[source.id] ?? [];
          history.push(appearance);
          uses[source.id] = history;
        }
        collectInsight(insights, entry, appearance, active, links, visible);
      }
    } catch {
      // One unavailable run must not hide readable facts or other verified catalogs.
      incomplete = true;
    }
  }
  return { runs: recent.length, incomplete, uses, insights: [...insights.values()] };
}

export interface LearningQuery {
  scope?: string;
  run?: string;
  offset?: number;
}

export const pageSize = 25;
export async function readLearning(
  workspace: Workspace,
  catalog: RunCatalog,
  query: LearningQuery,
  validations?: Validations,
) {
  const { scope: id, run, offset = 0 } = query;
  if (
    Object.keys(query).some(key => !['scope', 'run', 'offset'].includes(key)) ||
    (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))) ||
    (run !== undefined && (typeof run !== 'string' || !/^[0-9a-f]{24}$/.test(run))) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 10_000_000
  )
    throw new RpcFault('invalid_params');
  const { sources: all, unavailable } = sources(workspace);
  const profile = run ? catalog.binding(run).base.profile : undefined;
  const choices = all.filter(source => !run || source.scope.profile === profile);
  const selection = choices.find(source => !id || source.scope.id === id);
  const options = choices.map(source => source.scope);
  const base = { options, unavailable };
  if (!selection) return { ...base, missing: Boolean(id || run) };
  const { scope, owner } = selection;
  const index = await catalog.memoryIndex(selection);
  const links = new ReportLinks(index.origins);
  const frozen = run ? await snapshot(catalog, selection, run, links) : undefined;
  const project = existsSync(join(owner.directory, 'memory.sqlite'))
    ? MemoryHost.view(owner)
    : undefined;
  try {
    const page = project?.records(scope, offset, pageSize, frozen?.runId);
    const records = page?.records.map(item => record(project!, scope, links, item)) ?? [];
    const recent =
      project && !run
        ? await recentActivity(
            catalog,
            selection,
            project,
            index,
            links,
            new Set(records.map(row => row.id)),
          )
        : undefined;
    await links.resolve(catalog);
    return {
      ...base,
      scope,
      offset,
      pageSize,
      total: page?.total ?? 0,
      history: frozen?.history,
      recent,
      releases:
        validations && project && !run ? releases(project.rsi, selection, validations) : undefined,
      records,
    };
  } finally {
    project?.close();
  }
}
export type Learning = Awaited<ReturnType<typeof readLearning>>;
export type LearningPage = Extract<Learning, { scope: Scope }>;
export interface FeedbackChange {
  scope: string;
  id: string;
  action: 'correct' | 'retract';
  text: string;
}

/** A correction inherits its original scope. No caller can write an evaluation or strategy. */
export async function reviseFeedback(workspace: Workspace, body: Record<string, unknown>) {
  const { action, scope: requested, id, text } = body;
  if (
    Object.keys(body).length !== 4 ||
    (action !== 'correct' && action !== 'retract') ||
    typeof id !== 'string' ||
    !/^[0-9a-f]{64}$/.test(id) ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.includes('\0') ||
    Buffer.byteLength(text) > (action === 'correct' ? 4096 : 512)
  )
    throw new RpcFault('invalid_params');
  const { owner, scope } = resolveScope(workspace, requested);
  const project = MemoryHost.open(owner);
  try {
    const { document } = project.inspect(id);
    if (!matches(scope, document)) throw new RpcFault('invalid_params');
    if (action === 'retract') project.retract(id, text.trim());
    else {
      const fact = text.trim();
      const reportDigest = digest(['adf.owner-correction/v1', id, fact]);
      await project.correct(id, {
        runId: `correction-${reportDigest}`,
        reportDigest,
        fact,
        summary: Array.from(fact).slice(0, 120).join(''),
      });
    }
    return { ok: true };
  } finally {
    project.close();
  }
}
