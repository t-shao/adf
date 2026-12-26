import { type Compiled, topology } from '../analysis/workflow-map.js';
import { branchLabels } from '../templates/presentation.js';
import { templatePreviews } from '../templates/registry.js';
import type { WorkflowPreview } from './contracts.js';

/** A trusted embedding host supplies a graph view, never a path from a client
 * or a preset. A preview grants no access to a worker, run or approval. */
export interface WorkflowPreviewSource extends Compiled {
  readonly id: string;
  readonly title?: string;
  readonly publicRoutes?: readonly string[];
  readonly nodeLabels?: Readonly<Record<string, string>>;
}

function preview(source: WorkflowPreviewSource) {
  const { id, title } = source;
  const identity = { id, ...(title && { title }) };
  const routes = [...(source.publicRoutes ?? [])];
  const labels = { ...source.nodeLabels };
  const graph = source.getGraphAsync.bind(source);
  let pending: Promise<WorkflowPreview> | undefined;
  async function load(): Promise<WorkflowPreview> {
    try {
      return { ...identity, definition: topology(await graph(), routes, labels) };
    } catch {
      // Failure is local to this registration. Never return a provider's error.
      return identity;
    }
  }
  return () => {
    // A slow provider must not hold the entire catalog or shutdown open.
    // Keep one in-flight call across refreshes, even after we stop waiting.
    pending ??= new Promise<WorkflowPreview>(resolve => {
      const timeout = setTimeout(() => resolve(identity), 2000);
      void load().then(result => {
        clearTimeout(timeout);
        pending = result.definition ? Promise.resolve(result) : undefined;
        resolve(result);
      });
    });
    return pending;
  };
}

/** Only the successfully projected public definitions are cached, per workbench. */
export function previewCatalog(additional: readonly WorkflowPreviewSource[] = []) {
  const builtins: WorkflowPreviewSource[] = templatePreviews().map(entry => ({
    ...entry,
    publicRoutes: Object.keys(branchLabels),
  }));
  const ids = new Set<string>();
  const entries = [...builtins, ...additional].map(source => {
    // Preset revisions occupy the 64-character namespace on this route.
    if (
      typeof source.id !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,62}$/.test(source.id) ||
      ids.has(source.id)
    )
      throw new Error('Expected a unique workflow preview id');
    if (
      source.title !== undefined &&
      (typeof source.title !== 'string' || !source.title.trim() || source.title.length > 128)
    )
      throw new Error('Expected a public workflow title');
    ids.add(source.id);
    return preview(source);
  });
  return () => Promise.all(entries.map(read => read()));
}
