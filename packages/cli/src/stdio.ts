import { parseArgs } from 'node:util';
import {
  DEFAULT_MAX_FRAME_BYTES,
  type InitializeResult,
  PROTOCOL_VERSION,
  type RpcContext,
  RpcFault,
  type RpcMethodHandler,
  RpcServer,
  StdioRpcTransport,
  WORKFLOW_VERSION,
} from '@adf/protocol';
import { BlobStore } from '@adf/runtime/host';
import { submission } from './task-request.js';
import { executeWorkflowHost, workflowOutputs } from './workflow-host.js';
import { submissionId, Workspace } from './workspace.js';

type Params = Readonly<Record<string, unknown>>;
const extensions = {
  'workflow.submit': 'write',
  'workflow.decide': 'write',
  'workflow.resume': 'write',
  'workflow.status': 'read',
  'workflow.locate': 'read',
  'workflow.artifact': 'read',
} as const;

function only(body: Params, keys: readonly string[]) {
  if (Object.keys(body).some(key => !keys.includes(key)))
    throw new RpcFault('invalid_params', 'Unsupported request field');
}
function text(body: Params, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length < 1 || value.length > 160 || value.includes('\0'))
    throw new RpcFault('invalid_params', `Invalid ${key}`);
  return value;
}

class WorkflowRpcHandler implements RpcMethodHandler {
  readonly extensionMethods = extensions;
  constructor(private readonly workspace: Workspace) {}
  async handle(method: string, params: Params, context: RpcContext) {
    if (method === 'initialize') {
      return {
        protocolVersion: PROTOCOL_VERSION,
        driverVersion: 'workflow-host/v1',
        dataDir: this.workspace.root,
        maxFrameBytes: Math.min(
          Number(params.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES),
          DEFAULT_MAX_FRAME_BYTES,
        ),
        capabilities: {
          workflow: WORKFLOW_VERSION,
          tasks: 'adf.task/v1',
          blobStaging: false,
          preview: false,
          durableExecution: true,
          controlledCompare: false,
          productionFork: false,
        },
      } satisfies InitializeResult;
    }
    if (method === 'workflow.submit') {
      const { profile, key, task } = submission(params);
      return this.workspace.write(writer => writer.submit(profile, key, task ? { task } : {}));
    }
    if (method === 'workflow.locate') {
      only(params, ['idempotencyKey']);
      const runId = submissionId(text(params, 'idempotencyKey'));
      const { name } = this.workspace.binding(runId);
      return { runId, profile: name };
    }
    if (!Object.hasOwn(extensions, method)) throw new RpcFault('method_not_found');
    const runId = text(params, 'runId');
    const { owner } = this.workspace.binding(runId);
    if (method === 'workflow.status' || method === 'workflow.resume') {
      only(params, ['runId']);
      return executeWorkflowHost({
        action: method === 'workflow.status' ? 'status' : 'resume',
        ...owner,
      });
    }
    if (method === 'workflow.decide') {
      only(params, ['runId', 'approval', 'outcome', 'idempotencyKey']);
      const approval = text(params, 'approval');
      const decision = text(params, 'outcome');
      const key = text(params, 'idempotencyKey');
      if (decision !== 'approve' && decision !== 'reject') throw new RpcFault('invalid_params');
      return this.workspace.write(writer => writer.decide(runId, approval, decision, key));
    }
    only(params, ['runId', 'digest']);
    const sha = text(params, 'digest');
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new RpcFault('invalid_params');
    const status = await executeWorkflowHost({ action: 'status', ...owner });
    const diagnosis = 'approval' in status ? status.approval?.diagnosis : undefined;
    if (
      diagnosis?.digest !== sha &&
      !workflowOutputs(status).some(output => output.ref.digest === sha)
    )
      throw new RpcFault('blob_not_found', 'Artifact is not a published output of this run');
    const blob = new BlobStore(owner.dataDir, [], true).read(sha, 64 * 1024);
    const result = {
      digest: sha,
      byteLength: blob.byteLength,
      contentBase64: blob.toString('base64'),
    };
    if (!context.fits(result))
      throw new RpcFault('invalid_request', 'Artifact exceeds negotiated frame');
    return result;
  }
}

/** Process-owner supplied configuration only. No listener, uploads or remote policy mutation. */
export async function serveStdio(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      registry: { type: 'string' },
      'data-dir': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write('adf serve-stdio --registry FILE --data-dir DIR\n');
    return 0;
  }
  if (!values.registry || !values['data-dir'])
    throw new Error('serve-stdio requires --registry and --data-dir');
  const workspace = await Workspace.open(values['data-dir'], values.registry, true);
  await new StdioRpcTransport(
    new RpcServer(new WorkflowRpcHandler(workspace)),
    process.stdin,
    process.stdout,
  ).serve();
  return 0;
}
