import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import {
  BlobStore,
  MemoryHost,
  type MemoryRun,
  type ProjectMemory,
  type RsiTarget,
} from '@adf/runtime/host';

export interface Lesson {
  readonly summary: string;
  readonly fact: string;
}

export interface LearningReplay {
  readonly kind: 'learning';
  /** The decision asset is unchanged. Only the named learning policy varies. */
  readonly baseline: string;
  readonly proposed: string;
  readonly target: RsiTarget;
  readonly topics: readonly string[];
  readonly seed: readonly Lesson[];
}

export type ReplayArm = 'baseline' | 'proposed';

/** A private database and CAS per arm. No imports from the live project, provider, runner or
 * export grant. Replaying the same sanitized notes gives both arms identical initial ids. */
export async function withLearningMemory<T>(
  mode: LearningReplay,
  body: (memory: { before(side: ReplayArm, taskDigest: string): Promise<MemoryRun> }) => Promise<T>,
) {
  const root = mkdtempSync(join(tmpdir(), 'adf-shadow-'));
  const opened: ProjectMemory[] = [];
  try {
    const { workflow, role, node, contractDigest } = mode.target;
    async function branch(side: ReplayArm) {
      const directory = join(root, side);
      const blobs = new BlobStore(directory);
      const project = MemoryHost.open({ directory, project: 'shadow', topics: mode.topics });
      opened.push(project);
      for (const [index, { fact, summary }] of mode.seed.entries()) {
        await project.observe({
          partition: 'development',
          workflow,
          role,
          topics: mode.topics,
          ...(contractDigest && { contractDigest }),
          runId: `seed-${index}`,
          fact,
          summary,
          reportDigest: digest([index, fact, summary]),
        });
      }
      return (taskDigest: string) =>
        project.freeze(
          {
            runId: taskDigest,
            workflow,
            roles: { [role]: node },
            ...(contractDigest && { contractDigest }),
            taskDigest,
          },
          blobs,
        );
    }
    const branches = { baseline: await branch('baseline'), proposed: await branch('proposed') };
    return await body({ before: (side, task) => branches[side](task) });
  } finally {
    try {
      for (const project of opened) project.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
