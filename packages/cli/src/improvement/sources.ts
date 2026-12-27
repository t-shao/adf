import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  approvedMemory,
  type FeedbackDocument,
  loadHostPolicy,
  type MemoryHost,
  type MemoryPolicy,
  type RsiTarget,
} from '@adf/runtime/host';
import type { RunCatalog } from '../analysis/catalog.js';
import { registeredScope } from '../templates/registry.js';
import { readWorkflow } from '../workflow-definition.js';
import { workflowId } from '../workflows/registration.js';
import { profileFiles, type Workspace } from '../workspace.js';
import type { Origin, Scope } from './model.js';

export interface Source {
  scope: Scope;
  owner: MemoryPolicy;
  target: RsiTarget;
  assets: ReturnType<typeof readWorkflow>['assets'];
}

export function sources(workspace: Workspace) {
  const sources: Source[] = [];
  let unavailable = 0;
  for (const [name, profile] of workspace.currentProfiles()) {
    try {
      const owner = loadHostPolicy(profile.policyPath).memory;
      if (!owner) continue;
      const { source, revision } = profileFiles(profile);
      const { roles, original, assets } = readWorkflow(profile.config, source, profile.runners, {
        owner,
        task: profile.task,
        selection: 'scope',
        workflows: workspace.workflows,
      });
      const workflow = workflowId(original.steps);
      const registered: Source[] = [];
      for (const [role, node] of Object.entries(roles)) {
        if (!('memory' in node.config) || !node.config.memory) continue;
        const declaration = approvedMemory(node, owner, workflow, role);
        const contract = registeredScope(original.steps);
        const target = { workflow, role, node, ...contract };
        const id = digest([name, revision, target, owner]);
        const scope = {
          id,
          profile: name,
          title: profile.title,
          workflow,
          role,
          ...declaration,
          ...contract,
          external: Boolean(owner.hindsight),
        };
        registered.push({ scope, target, owner, assets });
      }
      sources.push(...registered);
    } catch {
      unavailable++;
    }
  }
  return { sources, unavailable };
}

export function resolveScope(workspace: Workspace, id: unknown) {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new RpcFault('invalid_params');
  const source = sources(workspace).sources.find(item => item.scope.id === id);
  if (!source || !existsSync(join(source.owner.directory, 'memory.sqlite')))
    throw new RpcFault('stale_conflict');
  return source;
}

type Verification = Pick<FeedbackDocument, 'runId' | 'reportDigest' | 'attemptId'>;

export function matches(scope: Scope, document: FeedbackDocument) {
  return (
    scope.workflow === document.workflow &&
    scope.role === document.role &&
    scope.contractDigest === document.contractDigest &&
    digest(scope.topics) === digest(document.topics)
  );
}

/** Corrections have their own identities. Link back to the measured run while
 * showing only the immediately preceding summary in the correction history. */
export function feedbackSource(
  project: ReturnType<typeof MemoryHost.view>,
  scope: Scope,
  document: FeedbackDocument,
) {
  let source = document;
  let previous: string | undefined;
  const seen = new Set<string>();
  while (matches(scope, source)) {
    if (!source.supersedes) return { source, previous };
    if (seen.has(source.supersedes)) break;
    seen.add(source.supersedes);
    source = project.inspect(source.supersedes).document;
    previous ??= source.summary;
  }
  throw new RpcFault('stale_conflict');
}

/** Batch by visible run. Keep private attempt IDs out of public Memory and RSI views. */
export class ReportLinks {
  private readonly pending = new Map<string, { row: Origin; source: Verification }[]>();

  constructor(private readonly origins: ReadonlyMap<string, string>) {}

  add<T extends object>(source: Verification, fields: T): T & Origin {
    const origin = this.origins.get(source.runId);
    const row: T & Origin = {
      ...fields,
      reportDigest: source.reportDigest,
      ...(origin && { origin }),
    };
    if (origin) {
      const group = this.pending.get(origin) ?? [];
      group.push({ row, source });
      this.pending.set(origin, group);
    }
    return row;
  }

  async resolve(catalog: Pick<RunCatalog, 'reportLinks'>) {
    for (const [origin, group] of this.pending) {
      const reports = await catalog.reportLinks(origin);
      for (const { source, row } of group) {
        const link = reports?.get(source.reportDigest, source.attemptId);
        if (link) row.evidence = link;
      }
    }
  }
}
