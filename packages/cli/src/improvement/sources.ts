import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  declaredTopics,
  loadHostPolicy,
  type MemoryPolicy,
  type MemorySelection,
  type RsiTarget,
} from '@adf/runtime/host';
import { readWorkflow } from '../workflow-definition.js';
import { profileFiles, type Workspace } from '../workspace.js';

export interface Scope extends MemorySelection {
  id: string;
  profile: string;
  title: string;
  external: boolean;
}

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
      const { roles, original, assets } = readWorkflow(
        profile.config,
        source,
        profile.runners,
        owner,
        profile.task,
        'scope',
      );
      const workflow = original.steps.kind;
      const registered: Source[] = [];
      for (const [role, node] of Object.entries(roles)) {
        if (!('memory' in node.config) || !node.config.memory) continue;
        const topics = declaredTopics(node, owner.topics);
        const target = { workflow, role, node };
        const id = digest([name, revision, target, owner]);
        const scope = {
          id,
          profile: name,
          title: profile.title,
          workflow,
          role,
          topics,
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
