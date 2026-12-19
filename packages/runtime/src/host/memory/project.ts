import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { traceOperation } from '../../observability/tracing.js';
import type { BlobStore } from '../../storage/blob-store.js';
import type { MemoryProvider } from '../memory.js';
import { ProjectRsi } from '../rsi/project.js';
import {
  localSnapshot,
  type MemorySnapshot,
  type SnapshotScope,
  selectionCounts,
  selectSnapshot,
} from './catalog.js';
import { describe, type MemoryObserver, notify, traceSelection } from './events.js';
import { hindsightProvider } from './hindsight.js';
import {
  developmentExport,
  type EligibleFeedback,
  FeedbackLedger,
  type MemoryObservation,
  type MemorySelection,
} from './ledger.js';
import { fields, type MemoryPolicy, memoryPolicy } from './policy.js';
import { type MemoryManifest, MemoryRun, type MemoryRunRequest, scopes } from './run.js';

/** Owner-only. Local development feedback is authoritative even when enrichment fails. */
export class ProjectMemory {
  private readonly policy: MemoryPolicy;
  private readonly provider: MemoryProvider | ReturnType<typeof hindsightProvider> | undefined;
  private readonly ledger: FeedbackLedger;
  private evolution?: ProjectRsi;

  get rsi() {
    this.evolution ??= new ProjectRsi(this.policy, this.ledger);
    return this.evolution;
  }

  constructor(
    owner: MemoryPolicy,
    provider?: MemoryProvider,
    private readonly observer?: MemoryObserver,
  ) {
    this.policy = memoryPolicy(owner);
    if (provider && (!this.policy.allowExport || !provider.id?.trim() || this.policy.hindsight)) {
      throw new Error('Memory export requires an explicit owner grant and one provider');
    }
    this.provider = provider ?? (this.policy.hindsight && hindsightProvider(this.policy.hindsight));
    this.ledger = new FeedbackLedger(this.policy);
  }

  close() {
    this.ledger.close();
  }

  async observe(input: MemoryObservation) {
    return this.record(input);
  }

  async correct(
    id: string,
    correction: Pick<MemoryObservation, 'runId' | 'fact' | 'summary' | 'reportDigest'>,
  ) {
    if (!fields(correction, ['runId', 'fact', 'summary', 'reportDigest'])) {
      throw new Error('A correction must inherit the original feedback scope');
    }
    const { workflow, role, topics, taskDigest } = this.ledger.document(id).document;
    const input = {
      ...correction,
      partition: 'development' as const,
      workflow,
      role,
      topics,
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
    const { document, state, retired } = this.ledger.document(id);
    return { id, document, state, retired };
  }

  retentionCounts() {
    return this.ledger.retentionCounts();
  }

  private record(input: MemoryObservation, supersedes?: string) {
    return traceOperation('memory', supersedes ? 'correct' : 'observe', async span => {
      const { runId, role } = input;
      const { id, state: recorded } = this.ledger.append(input, this.provider?.id, supersedes);
      const state = recorded === 'queued' && this.provider ? await this.retain(id) : recorded;
      span.setAttribute('adf.outcome', state);
      notify(this.observer, {
        event: 'feedback',
        runId,
        role,
        id,
        kind: supersedes ? 'correction' : 'fact',
        state,
      });
      return id;
    });
  }

  private async retain(id: string) {
    const provider = this.provider;
    if (!provider || !this.ledger.claim(id, provider.id)) return this.retention(id);
    const { document } = this.ledger.document(id);
    const { project, workflow, role, runId, partition, reportDigest, fact, topics } = document;
    const evidence = {
      project,
      workflow,
      role,
      runId,
      partition,
      reportDigest,
      fact: `[${topics.join(', ')}] ${fact}`,
    };
    let operation: string | undefined;
    try {
      const workload = document.implementation
        ? digest([topics, document.taskDigest ?? null, document.implementation.evalSpecDigest])
        : undefined;
      const result = await traceOperation('memory', 'retain', () =>
        workload && 'check' in provider
          ? provider.retain(evidence, id, workload)
          : provider.retain(evidence, id),
      );
      if (typeof result === 'string') operation = result;
    } catch {
      this.ledger.finish(id, 'unknown');
      return 'unknown' as const;
    }
    if (operation) this.ledger.finish(id, 'submitted', operation);
    else this.ledger.finish(id, 'completed');
    return operation ? ('submitted' as const) : ('completed' as const);
  }

  /** Only poll acknowledged async jobs. Never replay a pending or unknown submission. */
  private async confirm(items: EligibleFeedback[], runId: string) {
    const provider = this.provider;
    if (!provider || !('check' in provider)) return;
    const jobs = [...items.entries()].filter(
      ([, item]) => item.state === 'submitted' && item.provider === provider.id,
    );
    // Keep the newest jobs responsive without permanently pinning the queue behind them.
    const recent = jobs.slice(0, 5);
    const backlog = jobs.slice(5);
    const offset =
      backlog.length > 5 ? Number.parseInt(digest(runId).slice(0, 8), 16) % backlog.length : 0;
    const rotated = backlog.slice(offset, offset + 5);
    rotated.push(...backlog.slice(0, Math.min(offset, 5 - rotated.length)));
    await Promise.all(
      [...recent, ...rotated].map(async ([index, item]) => {
        const { operation, id } = item;
        if (!operation) return;
        let state: EligibleFeedback['state'];
        try {
          state = await traceOperation('memory', 'confirm', async span => {
            const checked = await provider.check(item.read().document, operation);
            span.setAttribute('adf.outcome', checked);
            return checked;
          });
        } catch {
          return;
        }
        if (state === 'submitted') return;
        this.ledger.confirm(id, operation, state);
        notify(this.observer, { event: 'confirmed', id, state });
        items[index] = { ...item, state };
      }),
    );
  }

  /** Development facts and explicit corrections only. No model suggestions or publish capability. */
  exportDevelopment(selection: MemorySelection) {
    return developmentExport([...this.ledger.development(selection)]);
  }

  private async select(targets: SnapshotScope[], runId: string) {
    // Take a consistent cut across roles without keeping locks over network calls.
    const selections = targets.map(scope => ({ scope, counts: selectionCounts() }));
    if (!this.provider) {
      return this.ledger.transaction(
        () =>
          selections.map(({ scope, counts }) => ({
            role: scope.role,
            counts,
            snapshot: traceSelection(counts, () =>
              localSnapshot(scope, this.ledger.local(scope, runId, scope.taskDigest), counts),
            ),
          })),
        'read',
      );
    }
    const eligible = this.ledger.transaction(
      () =>
        selections.map(({ scope, counts }) => ({
          scope,
          counts,
          items: this.ledger.active(scope, runId, scope.taskDigest),
        })),
      'read',
    );
    return Promise.all(
      eligible.map(async ({ scope, items, counts }) => {
        await this.confirm(items, runId);
        const snapshot = await traceSelection(counts, () =>
          selectSnapshot(scope, items, this.provider, counts),
        );
        return { role: scope.role, counts, snapshot };
      }),
    );
  }

  async freeze(input: MemoryRunRequest, blobs: BlobStore): Promise<MemoryRun> {
    return traceOperation('memory', 'freeze', () => this.freezeRun(input, blobs));
  }

  private async freezeRun(input: MemoryRunRequest, blobs: BlobStore) {
    const request = structuredClone(input);
    const { runId } = request;
    const targets = scopes(request, this.policy);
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
      snapshots: references,
    };
    return new MemoryRun(this.policy, request, manifest, blobs, feedback => this.observe(feedback));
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
      manifest.binding !== digest(targets) ||
      canonicalJson(references) !== canonicalJson(manifest.snapshots)
    )
      throw new Error('Memory manifest does not match the frozen run');
  }

  resume(request: MemoryRunRequest, manifest: MemoryManifest, blobs: BlobStore) {
    const run = new MemoryRun(this.policy, request, manifest, blobs, feedback =>
      this.observe(feedback),
    );
    this.assertFrozen(request, manifest);
    return run;
  }
}
