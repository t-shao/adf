import type { ArtifactRef, Binding, ExecStepNode } from '@adf/kernel';
import { computeBindingDigest } from '@adf/plugin-sdk';
import { RpcFault } from '@adf/protocol';
import type { Compiler, ExecutionCompileRequest } from '../compiler.js';
import { unisolatedSelection } from '../execution/isolation.js';
import { agentAdapter } from '../plugins/agent-adapters.js';
import { deploymentOf, type HostPolicy, unisolatedFacts } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';

export interface StepCompileRequest {
  readonly nodeId: string;
  readonly node: ExecStepNode;
  readonly artifacts: Readonly<Record<string, ArtifactRef>>;
  readonly baseline: ExecutionCompileRequest['baseline'];
}

/**
 * Host-side admission for an individual node. This is not an RPC accepting
 * arbitrary JavaScript and does not grant policy to a graph author. The owner
 * supplies the existing exact-node policy and the same CAS used by the runner.
 */
export function compileStep(
  compiler: Compiler,
  policy: HostPolicy,
  blobs: BlobStore,
  request: StepCompileRequest,
) {
  const { nodeId, node, artifacts, baseline } = request;
  if (
    deploymentOf(policy) === 'trusted-only' ||
    policy.unisolated !== unisolatedSelection() ||
    policy.allowsExecutionNode?.(node, blobs) !== true
  ) {
    throw new RpcFault('debug_isolation_refused', 'Execution requires an authorized host node');
  }
  const trajectory = node.config.trajectory;
  const agent = agentAdapter(node.runner);
  const credentials = (agent && policy.debugCredentials[agent.scope]) ?? {};
  if (
    (agent?.browserLogin?.(credentials) ?? false) !== (node.config.browserLogin === true) ||
    agent?.loginProfile?.(credentials) !== node.config.loginProfile
  )
    throw new RpcFault(
      'debug_isolation_refused',
      'Agent login requires matching task and host grants',
    );
  if (
    trajectory !== undefined &&
    (trajectory !== 'development' || policy.allowDevelopmentTrajectories !== true)
  )
    throw new RpcFault(
      'debug_isolation_refused',
      'Development trajectory capture requires owner approval',
    );
  const diagnostics = compiler.registry.get(node.runner).validateConfig(node.config, { node });
  if (diagnostics.length > 0) {
    throw new RpcFault('validation_failed', 'Invalid plugin configuration', { diagnostics });
  }
  const bindings = bindInputs(node, artifacts);
  const envelope = compiler.compileExecution(
    {
      nodeId,
      node,
      baseline,
      step: {
        runner: node.runner,
        config: node.config,
        bindings,
        bindingDigest: computeBindingDigest(bindings),
      },
    },
    {
      permissionPolicy: {
        trustedExecution: true,
        ...(policy.unisolated && unisolatedFacts),
        ...(trajectory === 'development' && { trajectory }),
      },
    },
  );
  return { envelope, bindings };
}

export function bindInputs(node: ExecStepNode, artifacts: StepCompileRequest['artifacts']) {
  if (Object.keys(artifacts).some(port => !Object.hasOwn(node.inputs, port))) {
    throw new RpcFault('validation_failed', 'Unexpected execution binding');
  }
  const bindings: Binding[] = [];
  for (const [consumerPort, port] of Object.entries(node.inputs)) {
    const ref = Object.hasOwn(artifacts, consumerPort) ? artifacts[consumerPort] : undefined;
    if (!ref && !port.required) continue;
    if (!ref || ref.kind !== port.kind || ref.schemaRef !== port.schemaRef) {
      throw new RpcFault('validation_failed', `Invalid execution binding: ${consumerPort}`);
    }
    for (const parentPort of port.lineageMatch ?? []) {
      const parent = Object.hasOwn(artifacts, parentPort) ? artifacts[parentPort] : undefined;
      if (
        !parent ||
        !ref.parents.some(
          item =>
            item.id === parent.id &&
            item.version === parent.version &&
            item.digest === parent.digest,
        )
      ) {
        throw new RpcFault('validation_failed', `Invalid execution lineage: ${consumerPort}`);
      }
    }
    bindings.push({ consumerPort, ref });
  }
  return bindings;
}
