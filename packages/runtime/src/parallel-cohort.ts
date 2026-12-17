import { createHash } from 'node:crypto';
import { canonicalJson } from '@adf/kernel';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { requireSafeTracing } from './langgraph-orchestration.js';

export const parallelOwned = 'adf-parallel-owned:';

export function bridgeParentFor(runId: string): string | undefined {
  return /^(adf-parallel-owned:[a-f0-9]{64}):child:[01]$/u.exec(runId)?.[1];
}

export function cohortHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export interface ParallelManifest {
  readonly runId: string;
  readonly groupId: string;
  readonly workflowDigest: string;
  readonly inputDigests: readonly [string, string];
}

export type BranchIndex = 0 | 1;
export type CohortFact =
  | { readonly kind: 'cancel' }
  | { readonly kind: 'retry'; readonly branch: BranchIndex; readonly attempt: number }
  | {
      readonly kind: 'result';
      readonly branch: BranchIndex;
      readonly attempt: number;
      readonly inputDigest: string;
      readonly outputDigest: string | null;
    };

export type CohortEffect =
  | {
      readonly id: string;
      readonly kind: 'branch';
      readonly branch: BranchIndex;
      readonly attempt: number;
      readonly inputDigest: string;
    }
  | { readonly id: string; readonly kind: 'join'; readonly outputs: readonly [string, string] };

type Branch = {
  readonly attempt: number;
  readonly receipt?: Extract<CohortFact, { kind: 'result' }>;
};
const digest = /^[a-f\d]{64}$/u;
const branchIndexes = [0, 1] as const;

export async function parallelPlan(
  manifest: ParallelManifest,
  facts: readonly CohortFact[],
): Promise<readonly CohortEffect[]> {
  requireSafeTracing();
  const key = cohortHash(['ADF/parallel-runtime/v1', manifest]);
  const branches: [Branch, Branch] = [{ attempt: 1 }, { attempt: 1 }];
  let cancelled = false;
  for (const fact of facts) {
    if (cancelled) throw new Error('Parallel cohort is cancelled');
    if (!['cancel', 'retry', 'result'].includes(fact.kind))
      throw new Error('Invalid parallel fact');
    if (fact.kind === 'cancel') {
      // A planned join is not a committed parent gate decision. The owner checks the
      // live parent Run head in the same SQLite transaction before persisting cancel.
      cancelled = true;
      continue;
    }
    const branch = branches[fact.branch];
    if (!branch || fact.attempt !== branch.attempt) throw new Error('Stale parallel attempt');
    if (fact.kind === 'retry') {
      if (branch.receipt?.outputDigest !== null) throw new Error('Parallel branch is not failed');
      branches[fact.branch] = { attempt: branch.attempt + 1 };
      continue;
    }
    if (
      fact.inputDigest !== manifest.inputDigests[fact.branch] ||
      (fact.outputDigest !== null && !digest.test(fact.outputDigest))
    )
      throw new Error('Invalid parallel result digest');
    if (branch.receipt && canonicalJson(branch.receipt) !== canonicalJson(fact))
      throw new Error('Conflicting parallel result receipt');
    branches[fact.branch] = { ...branch, receipt: fact };
  }
  const State = Annotation.Root({
    effects: Annotation<readonly CohortEffect[]>({
      reducer: (a, b) => [...a, ...b],
      default: () => [],
    }),
    left: Annotation<string | null>(),
    right: Annotation<string | null>(),
  });
  const graph = new StateGraph(State)
    .addNode('left_branch', () => branchNode(0))
    .addNode('right_branch', () => branchNode(1))
    .addNode('barrier', ({ left, right }) =>
      !cancelled && typeof left === 'string' && typeof right === 'string'
        ? {
            effects: [
              {
                id: cohortHash([key, 'join']),
                kind: 'join' as const,
                outputs: [left, right] as const,
              },
            ],
          }
        : {},
    )
    .addEdge(START, 'left_branch')
    .addEdge(START, 'right_branch')
    .addEdge(['left_branch', 'right_branch'], 'barrier')
    .addEdge('barrier', END)
    .compile();

  function branchNode(branch: BranchIndex): Partial<typeof State.State> {
    const { attempt, receipt } = branches[branch];
    if (cancelled) return {};
    if (receipt)
      return branch === 0 ? { left: receipt.outputDigest } : { right: receipt.outputDigest };
    return {
      effects: [
        {
          id: cohortHash([key, 'branch', branch, attempt]),
          kind: 'branch',
          branch,
          attempt,
          inputDigest: manifest.inputDigests[branch],
        },
      ],
    };
  }

  const result = await graph.invoke({ left: null, right: null });
  return result.effects;
}

export function validateParallelManifest(manifest: ParallelManifest): void {
  if (
    !manifest.groupId ||
    manifest.groupId.length > 128 ||
    !digest.test(manifest.workflowDigest) ||
    manifest.inputDigests.length !== branchIndexes.length ||
    !manifest.inputDigests.every(value => digest.test(value))
  ) {
    throw new Error('Invalid frozen parallel manifest');
  }
}
