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
import { RunCatalog } from './analysis/catalog.js';
import { listViews, resolveView, saveView } from './analysis/views.js';
import { forkRequest } from './exploration.js';
import { submission } from './task-request.js';
import {
  executeWorkflowHost,
  suggestWorkflow,
  WorkflowInspector,
  workflowOutputs,
} from './workflow-host.js';
import { publishedRound } from './workflow-inspection.js';
import { WorkflowRegistry } from './workflows/registry.js';
import { submissionId, Workspace } from './workspace.js';

type Params = Readonly<Record<string, unknown>>;
const extensions = {
  'workflow.submit': 'write',
  'workflow.suggest': 'write',
  'workflow.fork': 'write',
  'workflow.query': 'read',
  'workflow.analyze': 'read',
  'workflow.views': 'read',
  'workflow.save_view': 'write',
  'workflow.decide': 'write',
  'workflow.resume': 'write',
  'workflow.status': 'read',
  'workflow.locate': 'read',
  'workflow.artifact': 'read',
  'workflow.rounds': 'read',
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
  readonly extensionMethods;
  private readonly catalog: RunCatalog;
  constructor(
    private readonly workspace: Workspace,
    private readonly allowCancel: boolean,
  ) {
    this.extensionMethods = allowCancel
      ? { ...extensions, 'workflow.cancel': 'write' as const }
      : extensions;
    this.catalog = new RunCatalog(workspace);
  }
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
          ...(this.allowCancel && { cancellation: 'adf.cancellation/v1' as const }),
          views: 'adf.view/v1',
          analysis: 'adf.analysis/v1',
          guidance: 'adf.guidance/v1',
          rounds: 'adf.rounds/v1',
          exploration: 'adf.exploration/v1',
          blobStaging: false,
          preview: false,
          durableExecution: true,
          controlledCompare: false,
          productionFork: false,
        },
      } satisfies InitializeResult;
    }
    if (method === 'workflow.save_view') {
      only(params, ['view']);
      return saveView(this.workspace.root, params.view);
    }
    if (method === 'workflow.views') {
      only(params, []);
      return { views: listViews(this.workspace.root) };
    }
    if (method === 'workflow.analyze') {
      only(params, ['view', 'pair']);
      const result = await this.catalog.clientAnalysis(
        resolveView(this.workspace.root, params.view),
        params.pair,
      );
      if (!context.fits(result)) throw new RpcFault('invalid_request', 'Narrow the analysis scope');
      return result;
    }
    if (method === 'workflow.query') {
      only(params, ['view', 'limit', 'offset']);
      const { offset = 0, limit = 100 } = params;
      if (
        typeof offset !== 'number' ||
        typeof limit !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 200
      )
        throw new RpcFault('invalid_params');
      const view = resolveView(this.workspace.root, params.view);
      const result = await this.catalog.clientResults(view, offset, limit);
      if (!context.fits(result)) throw new RpcFault('invalid_request', 'Reduce the query limit');
      return result;
    }
    if (method === 'workflow.submit') {
      const { profile, key, task } = submission(params);
      return this.workspace.write(writer => writer.submit(profile, key, task ? { task } : {}));
    }
    if (method === 'workflow.fork') {
      const request = forkRequest(params);
      return this.workspace.write(writer => writer.fork(request));
    }
    if (method === 'workflow.locate') {
      only(params, ['idempotencyKey']);
      const runId = submissionId(text(params, 'idempotencyKey'));
      const { name } = this.workspace.binding(runId);
      return { runId, profile: name };
    }
    if (!Object.hasOwn(this.extensionMethods, method)) throw new RpcFault('method_not_found');
    const runId = text(params, 'runId');
    const { owner } = this.workspace.binding(runId);
    if (
      method === 'workflow.status' ||
      method === 'workflow.resume' ||
      method === 'workflow.cancel'
    ) {
      only(params, ['runId']);
      return executeWorkflowHost({
        action:
          method === 'workflow.cancel'
            ? 'cancel'
            : method === 'workflow.status'
              ? 'status'
              : 'resume',
        ...owner,
      });
    }
    if (method === 'workflow.rounds') {
      only(params, ['runId']);
      const { history } = (await new WorkflowInspector().read(owner, true)).inspection;
      if (!history?.rounds) throw new RpcFault('invalid_params', 'Round evidence is not enabled');
      const result = { rounds: history.rounds, partial: history.partial };
      if (!context.fits(result))
        throw new RpcFault('invalid_request', 'Round evidence exceeds the frame limit');
      return result;
    }
    if (method === 'workflow.suggest') {
      only(params, ['runId', 'idempotencyKey', 'text', 'role']);
      if (typeof params.text !== 'string') throw new RpcFault('invalid_params');
      return suggestWorkflow(owner, {
        key: text(params, 'idempotencyKey'),
        text: params.text,
        ...(params.role === undefined ? {} : { role: text(params, 'role') }),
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
      !workflowOutputs(status).some(output => output.ref.digest === sha) &&
      !(
        status.task?.evidence &&
        publishedRound((await new WorkflowInspector().read(owner, true)).inspection.history, sha)
      )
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
export async function serveStdio(
  args: readonly string[],
  workflows = new WorkflowRegistry(),
): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      registry: { type: 'string' },
      'data-dir': { type: 'string' },
      'allow-cancel': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write('adf serve-stdio --registry FILE --data-dir DIR [--allow-cancel]\n');
    return 0;
  }
  if (!values.registry || !values['data-dir'])
    throw new Error('serve-stdio requires --registry and --data-dir');
  const workspace = await Workspace.open(values['data-dir'], values.registry, true, workflows);
  await new StdioRpcTransport(
    new RpcServer(new WorkflowRpcHandler(workspace, values['allow-cancel'] === true)),
    process.stdin,
    process.stdout,
  ).serve();
  return 0;
}
