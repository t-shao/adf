import {
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
  type GraphDef,
  normalizeJsonValue,
  type WorkflowBundle,
} from '@adf/kernel';
import { RpcFault } from '@adf/protocol';

/** Deliberately not wf.ir/v1: an older Driver must never run one leg as a serial fallback. */
export const PARALLEL_ROUTER_IR = 'wf.ir/parallel-router-v1';
const exit = 'done';
const groupId = /^[\w-]{1,64}$/u;

interface Child {
  readonly key: 'left' | 'right';
  readonly graph: GraphDef;
}

export interface ParallelRouterBundle {
  readonly irVersion: typeof PARALLEL_ROUTER_IR;
  readonly groupId: string;
  readonly join: 'all_success';
  readonly children: readonly [Child, Child];
  readonly bundleDigest: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isParallelRouterRequest(value: unknown): boolean {
  return record(value)?.irVersion === PARALLEL_ROUTER_IR;
}

function reject(message: string, code = 'invalid_parallel_router_bundle'): never {
  throw new RpcFault('validation_failed', message, { kernelCode: code });
}

export type ValidatedParallelRouterGroup = {
  readonly manifest: ParallelRouterBundle;
  readonly children: readonly [WorkflowBundle, WorkflowBundle];
};

/** This admission guard does not create a Run or issue execution effects. */
export function validateParallelRouterBundle(
  input: unknown,
  validateBuiltinBundle: (bundle: WorkflowBundle) => void,
): ValidatedParallelRouterGroup {
  const candidate = record(normalizeJsonValue(input));
  if (
    !candidate ||
    Object.keys(candidate).sort().join(':') !== 'bundleDigest:children:groupId:irVersion:join' ||
    candidate.irVersion !== PARALLEL_ROUTER_IR ||
    typeof candidate.groupId !== 'string' ||
    !groupId.test(candidate.groupId) ||
    candidate.join !== 'all_success' ||
    !Array.isArray(candidate.children) ||
    candidate.children.length !== 2
  )
    reject('Expected a frozen two-router AND group');

  const { bundleDigest, ...body } = candidate;
  if (bundleDigest !== computeCanonicalDigest(body)) reject('Parallel bundle digest mismatch');

  function child(index: 0 | 1, key: Child['key']): WorkflowBundle {
    const entry = record((candidate!.children as unknown[])[index]);
    if (!entry || Object.keys(entry).sort().join(':') !== 'graph:key' || entry.key !== key) {
      reject('Parallel branches have fixed, distinct left/right slots');
    }
    const graph = record(entry.graph) as unknown as GraphDef | undefined;
    const nodes = record(graph?.nodes);
    const outcomes = record(graph?.outcomes);
    const declaredInputs = record(graph?.inputs);
    if (
      !graph ||
      !nodes ||
      Object.keys(nodes).length !== 1 ||
      !declaredInputs ||
      Object.keys(declaredInputs).length !== 0 ||
      !outcomes ||
      Object.keys(outcomes).join() !== exit ||
      !record(outcomes[exit]) ||
      !record(graph.outcomes[exit]!.outputs) ||
      Object.keys(graph.outcomes[exit]!.outputs).length !== 0 ||
      !Array.isArray(graph.edges) ||
      graph.edges.length > 8 ||
      !Object.hasOwn(nodes, graph.entryNodeId)
    )
      reject('Each branch must have one builtin router with one empty terminal exit');
    const router = graph.nodes[graph.entryNodeId];
    if (
      router?.kind !== 'exec' ||
      router.runner?.id !== 'builtin:router' ||
      router.runner.version !== 1 ||
      router.activationMode === 'explicit' ||
      router.writeScope !== undefined ||
      !Array.isArray(router.outcomes) ||
      router.outcomes.length > 8 ||
      !record(router.inputs) ||
      Object.keys(router.inputs).length !== 0 ||
      !record(router.outputs) ||
      Object.keys(router.outputs).length !== 0 ||
      graph.edges.some(edge => edge?.to?.kind !== 'graph_outcome' || edge.to.outcome !== exit)
    )
      reject('Parallel branches accept only auto, read-only builtin:router v1');
    const graphDigest = computeGraphDigest(graph);
    const childBundle = {
      irVersion: 'wf.ir/v1' as const,
      entry: graphDigest,
      graphs: { [graphDigest]: graph },
    };
    const bundle = { ...childBundle, bundleDigest: computeBundleDigest(childBundle) };
    validateBuiltinBundle(bundle);
    return bundle;
  }
  return {
    manifest: candidate as unknown as ParallelRouterBundle,
    children: [child(0, 'left'), child(1, 'right')],
  };
}

export function blockParallelRouterAdmission(
  input: unknown,
  optIn: boolean,
  validateBuiltinBundle: (bundle: WorkflowBundle) => void,
): never {
  if (!optIn) reject('Parallel router orchestration is not enabled', 'parallel_router_disabled');
  validateParallelRouterBundle(input, validateBuiltinBundle);
  reject('Parallel router dispatch has not been enabled', 'parallel_router_dispatch_unavailable');
}
