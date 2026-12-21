import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { BlobStore, type FeedbackDocument, MemoryHost, readMemoryCatalog } from '@adf/runtime/host';
import type { RunCatalog } from '../analysis/catalog.js';
import type { Workspace } from '../workspace.js';
import { releases } from './releases.js';
import { resolveScope, type Scope, type Source, sources } from './sources.js';
import type { Validations } from './validation.js';

function matches(scope: Scope, document: FeedbackDocument) {
  return (
    scope.workflow === document.workflow &&
    scope.role === document.role &&
    digest(scope.topics) === digest(document.topics)
  );
}

type Reader = ReturnType<typeof MemoryHost.view>;
function record(
  project: Reader,
  scope: Scope,
  origins: Map<string, string>,
  { id, document, state }: ReturnType<Reader['records']>['records'][number],
) {
  const { kind, fact, summary, reportDigest, supersedes, implementation } = document;
  const source = supersedes ? project.inspect(supersedes).document : document;
  if (!matches(scope, source)) throw new RpcFault('stale_conflict');
  const origin = origins.get(source.runId);
  return {
    id,
    kind,
    fact,
    summary,
    reportDigest,
    ...(origin ? { origin } : {}),
    ...(supersedes ? { previous: source.summary } : {}),
    ...(implementation
      ? { strategies: implementation.strategies, measurement: implementation.measurement }
      : {}),
    pending: state !== 'completed' && state !== 'local',
  };
}

async function snapshot(
  catalog: RunCatalog,
  { scope, owner }: Source,
  run: string,
  origins: Map<string, string>,
) {
  const binding = catalog.binding(run);
  const { status, summary } = await catalog.inspect(binding);
  const memory = status.memory;
  const identity = memory?.roles[scope.role]?.digest;
  if (
    summary.profile !== scope.profile ||
    status.workflow !== scope.workflow ||
    !identity ||
    !memory
  )
    throw new RpcFault('stale_conflict');
  const {
    partial,
    entries,
    scope: frozen,
  } = readMemoryCatalog(new BlobStore(binding.owner.dataDir, [], true), scope.role, identity);
  if (
    frozen.project !== owner.project ||
    frozen.workflow !== scope.workflow ||
    digest(frozen.topics) !== digest(scope.topics)
  )
    throw new RpcFault('stale_conflict');
  return {
    runId: memory.runId,
    history: {
      run,
      partial,
      entries: entries.map(({ id, reads, entry }) => ({
        id,
        reads,
        kind: entry.kind,
        summary: entry.summary,
        text: entry.text,
        uncertainty: entry.uncertainty,
        suggestion: entry.suggestion,
        sources: entry.sources.map(source => ({
          summary: source.summary,
          origin: origins.get(source.runId),
        })),
      })),
    },
  };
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
  const origins = await catalog.memoryOrigins();
  const frozen = run ? await snapshot(catalog, selection, run, origins) : undefined;
  const project = existsSync(join(owner.directory, 'memory.sqlite'))
    ? MemoryHost.view(owner)
    : undefined;
  try {
    const page = project?.records(scope, offset, pageSize, frozen?.runId);
    return {
      ...base,
      scope,
      offset,
      pageSize,
      total: page?.total ?? 0,
      history: frozen?.history,
      releases:
        validations && project && !run ? releases(project.rsi, selection, validations) : undefined,
      records: page?.records.map(item => record(project!, scope, origins, item)) ?? [],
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
