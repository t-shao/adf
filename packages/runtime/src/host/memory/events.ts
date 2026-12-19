import { traceOperation } from '../../observability/tracing.js';
import type { MemorySnapshot, SelectionCounts } from './catalog.js';
import type { Retention } from './ledger.js';

export type MemoryEvent =
  | {
      event: 'feedback';
      runId: string;
      role: string;
      id: string;
      kind: 'fact' | 'correction';
      state: Retention['state'];
    }
  | { event: 'retracted'; id: string }
  | { event: 'confirmed'; id: string; state: 'completed' | 'unknown' }
  | {
      event: 'selection';
      runId: string;
      role: string;
      snapshot: string;
      counts: SelectionCounts;
      catalog: ReturnType<typeof describe>;
    };

export type MemoryObserver = (event: MemoryEvent) => void;

/** An optional local hook. A failed observer must not turn a committed result into a retry. */
export function notify(observer: MemoryObserver | undefined, event: MemoryEvent) {
  if (!observer) return;
  try {
    void Promise.resolve(observer(event)).catch(() => {});
  } catch {
    // The ledger, CAS and required tool audit remain authoritative.
  }
}

export function describe(snapshot: MemorySnapshot) {
  const { entries, retrieval } = snapshot;
  return {
    entries: entries.length,
    retrieval,
    suggestions: entries.filter(entry => entry.kind === 'suggestion' || entry.suggestion).length,
    corrections: entries.filter(entry => entry.kind === 'correction').length,
  };
}

export function traceSelection<Result extends MemorySnapshot | Promise<MemorySnapshot>>(
  counts: SelectionCounts,
  select: () => Result,
) {
  return traceOperation('memory', 'select', span => {
    const record = (value: MemorySnapshot) => {
      const result = describe(value);
      span.setAttributes({
        'adf.outcome': result.retrieval,
        'adf.memory.entries': result.entries,
        'adf.memory.suggestions': result.suggestions,
      });
      for (const [key, count] of Object.entries(counts))
        span.setAttribute(`adf.memory.${key}`, count);
    };
    const snapshot = select();
    if (snapshot instanceof Promise) void snapshot.then(record, () => {});
    else record(snapshot);
    return snapshot;
  });
}
