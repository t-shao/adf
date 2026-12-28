import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { traceOperation } from '../observability/tracing.js';
import type { BlobStore } from '../storage/blob-store.js';
import {
  developmentExport,
  type MemoryObservation,
  type MemorySelection,
} from './feedback/evidence.js';
import { FeedbackLedger, type TransferResolution } from './feedback/ledger.js';
import {
  type ArchiveSelection,
  projectMaterials,
  type RegisteredReplay,
} from './feedback/materials.js';
import { fields } from './feedback/scope.js';
import {
  type MemorySnapshot,
  type SnapshotScope,
  selectionCounts,
  selectSnapshot,
  withMaterials,
} from './memory/catalog.js';
import { describe, type MemoryObserver, notify, traceSelection } from './memory/events.js';
import { hindsightProvider } from './memory/hindsight.js';
import { type MemoryPolicy, memoryPolicy } from './memory/policy.js';
import { type Provider, recall, retain, validateProvider } from './memory/provider.js';
import { type MemoryManifest, MemoryRun, type MemoryRunRequest, scopes } from './memory/run.js';
import { openRsiStore } from './rsi/journal.js';
import { ProjectRsi } from './rsi/project.js';

/** Owner-only. Local development feedback is authoritative even when enrichment fails. */
export class ProjectMemory {
  private readonly policy: MemoryPolicy;
  private readonly provider: Provider | undefined;
  private readonly ledger: FeedbackLedger;
  private evolution?: ProjectRsi;

  get rsi() {
    this.evolution ??= new ProjectRsi(this.policy, openRsiStore(this.ledger));
    return this.evolution;
  }

  constructor(
    owner: MemoryPolicy,
    provider?: Provider,
    private readonly observer?: MemoryObserver,
    readOnly = false,
  ) {
    this.policy = memoryPolicy(owner);
    if (provider && (!this.policy.allowExport || this.policy.hindsight)) {
      throw new Error('Memory export requires an explicit owner grant and one provider');
    }
    this.provider = readOnly
      ? undefined
      : (provider ?? (this.policy.hindsight && hindsightProvider(this.policy.hindsight)));
    if (this.provider) validateProvider(this.provider);
    this.ledger = new FeedbackLedger(this.policy, readOnly);
  }

  close() {
    this.ledger.close();
  }

  async observe(input: MemoryObservation, selection?: ArchiveSelection) {
    return this.record(input, undefined, selection);
  }

  async correct(
    id: string,
    correction: Pick<MemoryObservation, 'runId' | 'fact' | 'summary' | 'reportDigest'>,
  ) {
    if (!fields(correction, ['runId', 'fact', 'summary', 'reportDigest'])) {
      throw new Error('A correction must inherit the original feedback scope');
    }
    const { workflow, role, topics, taskDigest, contractDigest } =
      this.ledger.document(id).document;
    const input = {
      ...correction,
      partition: 'development' as const,
      workflow,
      role,
      topics,
      ...(contractDigest && { contractDigest }),
      ...(taskDigest === undefined ? {} : { taskDigest }),
    };
    return this.record(input, id);
  }

  retract(id: string, reason: string) {
    traceOperation('memory', 'retract', () => this.ledger.retract(id, reason));
    notify(this.observer, { event: 'retracted', id });
  }

  retention(id: string) {
    return this.ledger.document(id).state;
  }

  /** Owner audit only. Withdrawn sources are never returned by Recall or development export. */
  inspect(id: string) {
    return this.ledger.transaction(() => {
      const { document, state, retired, provider, operation } = this.ledger.document(id);
      const reconciliation = this.ledger.reconciliation(id);
      const evalSpecDigest =
        document.implementation?.evalSpecDigest ?? this.ledger.evaluationSpec(id);
      return {
        id,
        document,
        state,
        retired,
        ...(evalSpecDigest && { evalSpecDigest }),
        ...(provider && { providerId: provider }),
        ...(operation && { operationId: operation }),
        ...(reconciliation && { reconciliation }),
      };
    }, 'read');
  }

  /** Stop the original sender and verify the remote receipt before resolving an ambiguous send. */
  reconcile(id: string, resolution: TransferResolution) {
    return traceOperation('memory', 'reconcile', span => {
      const state = this.ledger.reconcile(id, this.provider?.id, resolution);
      span.setAttribute('adf.outcome', state);
      return state;
    });
  }

  retentionCounts() {
    return this.ledger.retentionCounts();
  }

  async observeBatch(
    entries: readonly {
      observation: MemoryObservation;
      selection?: ArchiveSelection;
      replay?: RegisteredReplay;
    }[],
  ) {
    const prepared = entries.map(({ observation: input, selection, replay }) => ({
      input,
      ...(replay && { replay }),
      ...(selection && { materials: projectMaterials(this.policy, input, selection) }),
    }));
    const records = this.ledger.appendBatch(prepared, this.provider?.id);
    // External retention and activity only start after the entire batch commits.
    for (const [index, record] of records.entries()) {
      await this.publishFeedback(prepared[index]!.input, record, 'fact');
    }
  }

  private record(input: MemoryObservation, supersedes?: string, selection?: ArchiveSelection) {
    return traceOperation('memory', supersedes ? 'correct' : 'observe', async span => {
      const materials = selection && projectMaterials(this.policy, input, selection);
      const record = this.ledger.append(input, this.provider?.id, supersedes, materials);
      const state = await this.publishFeedback(input, record, supersedes ? 'correction' : 'fact');
      span.setAttribute('adf.outcome', state);
      return record.id;
    });
  }

  private async publishFeedback(
    { runId, role }: MemoryObservation,
    { id, state: recorded }: ReturnType<FeedbackLedger['append']>,
    kind: 'fact' | 'correction',
  ) {
    const state = recorded === 'queued' && this.provider ? await this.retain(id) : recorded;
    notify(this.observer, { event: 'feedback', runId, role, id, kind, state });
    return state;
  }

  private async retain(id: string) {
    const provider = this.provider;
    if (!provider || !this.ledger.claim(id, provider.id)) return this.retention(id);
    const { document } = this.ledger.document(id);
    let operation: string | undefined;
    try {
      const spec =
        document.context && !document.implementation ? this.ledger.evaluationSpec(id) : undefined;
      operation = await traceOperation('memory', 'retain', () =>
        retain(provider, id, document, spec, this.policy.hindsight?.compareInputs),
      );
    } catch {
      this.ledger.finish(id, 'unknown');
      return 'unknown' as const;
    }
    const state = operation ? 'submitted' : 'completed';
    this.ledger.finish(id, state, operation);
    return state;
  }

  /** Exact topic scope, newest first. Never export inferred advice as evidence. */
  records(
    selection: MemorySelection & { sources?: readonly string[] },
    offset = 0,
    limit = 40,
    runId?: string,
  ) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new Error('Expected a bounded development page');
    return this.ledger.page(selection, offset, limit, runId);
  }

  /** Development facts and explicit corrections only. No model suggestions or publish capability. */
  exportDevelopment(selection: MemorySelection) {
    return developmentExport([...this.ledger.development(selection)]);
  }

  private async select(targets: SnapshotScope[], runId: string) {
    const provider = this.provider;
    const sources = this.ledger.forRun(targets, runId, provider?.id);
    const batches =
      provider &&
      (await Promise.all(
        sources.map(
          ({ scope, transfers }) =>
            transfers &&
            recall(provider, scope, transfers, (job, state) => {
              if (this.ledger.confirm(job.id, job.operation, state))
                notify(this.observer, { event: 'confirmed', id: job.id, state });
            }),
        ),
      ));
    return this.ledger.transaction(
      () =>
        sources.map(({ scope, rows, lookup }, index) => {
          const counts = selectionCounts();
          const batch = batches?.[index] ?? { retrieval: 'local' as const };
          const snapshot = traceSelection(counts, () =>
            withMaterials(
              selectSnapshot(scope, rows, counts, batch, lookup),
              id => this.ledger.materials(id) ?? [],
            ),
          );
          return { role: scope.role, counts, snapshot };
        }),
      'read',
    );
  }

  /** Start a distinct feedback stream on the exact snapshots of a verified parent.
   * The source is already local. A fork must never issue a new semantic search. */
  async inherit(
    input: MemoryRunRequest,
    source: MemoryManifest,
    blobs: BlobStore,
  ): Promise<MemoryRun> {
    if (input.runId === source.runId) throw new Error('A branch needs a new memory run');
    const request = structuredClone(input);
    const binding = digest([scopes(request, this.policy), this.provider?.id ?? null]);
    this.ledger.transaction(() => {
      this.assertFrozen({ ...request, runId: source.runId }, source);
      const stored = this.ledger.frozen(source.runId, binding)!;
      const snapshots: Record<string, MemorySnapshot> = JSON.parse(stored);
      for (const snapshot of Object.values(snapshots)) {
        for (const entry of snapshot.entries) {
          if (entry.sources.some(item => this.ledger.document(item.id).retired))
            throw new Error('Inherited memory contains a withdrawn source');
        }
      }
      if (this.ledger.commit(request.runId, binding, stored) !== stored)
        throw new Error('Different snapshots already pinned for this branch');
    });
    return this.freeze(request, blobs);
  }

  async freeze(input: MemoryRunRequest, blobs: BlobStore): Promise<MemoryRun> {
    return traceOperation('memory', 'freeze', () => this.freezeRun(input, blobs));
  }

  private async freezeRun(input: MemoryRunRequest, blobs: BlobStore) {
    const request = structuredClone(input);
    const { runId } = request;
    const targets = scopes(request, this.policy);
    if (request.taskDigest || request.evalSpecDigests?.length)
      this.ledger.developmentInput(
        request.taskDigest,
        request.sourceDigest,
        request.evalSpecDigests,
      );
    const binding = digest([targets, this.provider?.id ?? null]);
    let stored = this.ledger.frozen(runId, binding);
    if (!stored) {
      const entries = await this.select(Object.values(targets), runId);
      const selected = canonicalJson(
        Object.fromEntries(entries.map(item => [item.role, item.snapshot])),
      );
      stored = this.ledger.commit(runId, binding, selected);
      if (stored === selected && this.observer) {
        for (const { role, counts, snapshot } of entries)
          notify(this.observer, {
            event: 'selection',
            runId,
            role,
            counts,
            catalog: describe(snapshot),
            snapshot: digest(snapshot),
          });
      }
    }
    const snapshots: Record<string, MemorySnapshot> = JSON.parse(stored);
    const references: Record<string, string> = {};
    for (const [role, snapshot] of Object.entries(snapshots)) {
      references[role] = (await blobs.putBytes(Buffer.from(canonicalJson(snapshot)))).digest;
    }
    const manifest: MemoryManifest = {
      version: 'adf.memory-run/v1',
      runId,
      binding: digest(targets),
      ...(request.contractDigest && { contractDigest: request.contractDigest }),
      snapshots: references,
    };
    return new MemoryRun(this.policy, request, manifest, blobs, {
      batch: entries => this.observeBatch(entries),
    });
  }

  /** Check the local run and export destination before attaching a writer after restart. */
  assertFrozen(request: MemoryRunRequest, manifest: MemoryManifest) {
    const targets = scopes(request, this.policy);
    const binding = digest([targets, this.provider?.id ?? null]);
    const stored = this.ledger.frozen(request.runId, binding);
    if (!stored) throw new Error('Missing frozen memory run');
    const snapshots: Record<string, MemorySnapshot> = JSON.parse(stored);
    const references = Object.fromEntries(
      Object.entries(snapshots).map(([role, snapshot]) => [role, digest(snapshot)]),
    );
    if (
      manifest.version !== 'adf.memory-run/v1' ||
      manifest.runId !== request.runId ||
      manifest.contractDigest !== request.contractDigest ||
      manifest.binding !== digest(targets) ||
      canonicalJson(references) !== canonicalJson(manifest.snapshots)
    )
      throw new Error('Memory manifest does not match the frozen run');
  }

  resume(request: MemoryRunRequest, manifest: MemoryManifest, blobs: BlobStore) {
    const run = new MemoryRun(this.policy, request, manifest, blobs, {
      batch: entries => this.observeBatch(entries),
    });
    this.assertFrozen(request, manifest);
    return run;
  }
}

/** Open the owner's project. All workflows use the same frozen-run and feedback contracts. */
export const MemoryHost = {
  /** Read an existing project without initialization, provider calls or schema updates. */
  view(owner: MemoryPolicy): Pick<ProjectMemory, 'records' | 'inspect' | 'close'> & {
    readonly rsi: Pick<
      ProjectRsi,
      | 'history'
      | 'timeline'
      | 'developmentHistory'
      | 'available'
      | 'inspect'
      | 'assess'
      | 'preview'
      | 'registerRule'
      | 'variants'
    >;
  } {
    return new ProjectMemory(owner, undefined, undefined, true);
  },
  open(owner: MemoryPolicy, provider?: Provider, observer?: MemoryObserver) {
    return new ProjectMemory(owner, provider, observer);
  },
};
