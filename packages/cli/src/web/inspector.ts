import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { BlobStore, loadHostPolicy } from '@adf/runtime/host';
import { openBrowser, webSessionUrl } from '../browser.js';
import type { ValidationPlan } from '../improvement/validation.js';
import { parseRunnerFlags } from '../workflow-cli.js';
import { executeWorkflowHost, type WorkflowHostStatus, workflowOutputs } from '../workflow-host.js';
import type { RegisteredWorkflow } from '../workflows/registration.js';
import { WorkflowRegistry } from '../workflows/registry.js';
import { Workspace } from '../workspace.js';
import { attachment, jsonBody, maxDownloadBytes, readChoice, workspaceRequest } from './api.js';
import type { ExplorationSubmitter } from './launch.js';
import { availableApproval, inspectorSnapshot } from './projection.js';
import { exactOrigin, hasOwnerSession, send } from './session.js';
import { Workbench, type WorkbenchSources } from './workbench.js';

const page = readFileSync(new URL('./static/inspector.html', import.meta.url));
const stylesheet = readFileSync(new URL('./static/style.css', import.meta.url));
function asset(path: string) {
  if (path === '/') return { content: page, type: 'text/html; charset=utf-8' };
  if (path === '/style.css') return { content: stylesheet, type: 'text/css; charset=utf-8' };
  const shared = path === '/analysis/model.js' || path === '/labels.js';
  if (!shared && !/^\/ui\/[a-z-]+\.js$/.test(path)) return;
  try {
    return {
      content: readFileSync(
        new URL(path === '/analysis/model.js' ? `..${path}` : `.${path}`, import.meta.url),
      ),
      type: 'text/javascript; charset=utf-8',
    };
  } catch {
    return;
  }
}

export { inspectorSnapshot } from './projection.js';

type ReviewDecision = 'approve' | 'reject';

export async function inspectorRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: {
    hosts: readonly string[];
    token: string;
    workbench?: Workbench;
    status?(): Promise<WorkflowHostStatus>;
    artifact?(digest: string): Buffer;
    cancel?(): Promise<WorkflowHostStatus>;
    decide?(approval: string, decision: ReviewDecision): Promise<WorkflowHostStatus>;
  },
) {
  if (
    request.headersDistinct.host?.length !== 1 ||
    !options.hosts.includes(request.headers.host ?? '')
  )
    return send(response, 403, 'Forbidden');
  const path = request.url ?? '';
  const file = request.method === 'GET' ? asset(path) : undefined;
  if (file) return send(response, 200, file.content, file.type);
  if (options.workbench && (path === '/api/workspace' || path.startsWith('/api/workspace/'))) {
    if (
      !hasOwnerSession(request, options.hosts, options.token) ||
      (request.method === 'POST' && !exactOrigin(request))
    )
      return send(response, 403, 'Forbidden');
    return workspaceRequest(request, response, options.workbench);
  }
  if (!options.status || !options.artifact) return send(response, 404, 'Not found');
  if (request.method === 'POST' && path === '/api/workflow/decide' && options.decide) {
    if (!hasOwnerSession(request, options.hosts, options.token) || !exactOrigin(request))
      return send(response, 403, 'Forbidden');
    const body = await jsonBody(request).catch(() => undefined);
    const input = body && Object.keys(body).length === 2 ? readChoice(body) : undefined;
    if (!input) return send(response, 400, 'Invalid decision');
    try {
      const pending = availableApproval(await options.status());
      if (pending?.approval !== input.approval)
        return send(response, 409, 'The pending approval changed. Refresh status.');
      const status = await options.decide(input.approval, input.decision);
      return send(response, 200, JSON.stringify(inspectorSnapshot(status)), 'application/json');
    } catch {
      return send(response, 409, 'Decision not confirmed. Refresh status before retrying.');
    }
  }
  if (request.method === 'POST' && path === '/api/workflow/cancel' && options.cancel) {
    if (!hasOwnerSession(request, options.hosts, options.token) || !exactOrigin(request))
      return send(response, 403, 'Forbidden');
    if (
      request.headers['transfer-encoding'] ||
      Number(request.headers['content-length'] ?? 0) !== 0
    )
      return send(response, 400, 'Unexpected cancellation input');
    try {
      const status = await options.cancel();
      return send(response, 200, JSON.stringify(inspectorSnapshot(status)), 'application/json');
    } catch {
      return send(response, 409, 'Cancellation not confirmed. Refresh status.');
    }
  }
  if (request.method !== 'GET') return send(response, 405, 'Method not allowed');
  if (!hasOwnerSession(request, options.hosts, options.token))
    return send(response, 403, 'Forbidden');
  const sha = /^\/api\/workflow\/artifact\/([a-f0-9]{64})$/.exec(path ?? '')?.[1];
  if (path !== '/api/workflow/status' && !sha) return send(response, 404, 'Not found');
  try {
    const status = await options.status();
    const approval = options.decide ? availableApproval(status) : undefined;
    if (!sha) {
      const snapshot = {
        ...inspectorSnapshot(status),
        ...(approval ? { review: approval } : {}),
        ...(options.cancel
          ? {
              canCancel: [
                'pending',
                'waiting_approval',
                'cancel_requested',
                'cancel_needs_recovery',
              ].includes(status.status),
            }
          : {}),
      };
      return send(response, 200, JSON.stringify(snapshot), 'application/json');
    }
    if (
      (!approval || !('artifact' in approval) || approval.artifact !== sha) &&
      !workflowOutputs(status).some(({ ref }) => ref.digest === sha)
    )
      return send(response, 404, 'Not found');
    return attachment(response, options.artifact(sha));
  } catch (error) {
    if (error instanceof Error && error.message === 'blob_size_exceeded')
      return send(response, 413, 'Use the CLI for this file');
    return send(response, 409, 'The run is unavailable right now. Check the local CLI.');
  }
}

function singleRun(
  owner: { dataDir: string; policyPath: string; runners: ReturnType<typeof parseRunnerFlags> },
  workbench: Workbench,
) {
  const grants = workbench.grants;
  return {
    status: () => workbench.singleStatus(),
    ...(grants.cancel ? { cancel: () => executeWorkflowHost({ action: 'cancel', ...owner }) } : {}),
    ...(grants.decide
      ? {
          decide: (approval: string, decision: ReviewDecision) =>
            executeWorkflowHost({ action: 'decide', ...owner, approval, decision }),
        }
      : {}),
    artifact: (sha: string) => new BlobStore(owner.dataDir, [], true).read(sha, maxDownloadBytes),
  };
}

export interface WorkbenchOptions extends WorkbenchSources {
  workflows?: readonly RegisteredWorkflow[];
  submitter?: ExplorationSubmitter | undefined;
  plans?: readonly ValidationPlan[];
}

export async function serveInspector(
  args: readonly string[],
  {
    submitter,
    plans = [],
    previews = [],
    histories = [],
    workflows: registrations = [],
  }: WorkbenchOptions = {},
) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'data-dir': { type: 'string' },
      policy: { type: 'string' },
      registry: { type: 'string' },
      'allow-run': { type: 'boolean' },
      'allow-views': { type: 'boolean' },
      'allow-guidance': { type: 'boolean' },
      'allow-rsi': { type: 'boolean' },
      'allow-validate': { type: 'boolean' },
      'allow-publish': { type: 'boolean' },
      'allow-memory': { type: 'boolean' },
      'allow-feedback': { type: 'boolean' },
      'allow-explore': { type: 'boolean' },
      'allow-resume': { type: 'boolean' },
      port: { type: 'string' },
      open: { type: 'boolean' },
      'allow-decisions': { type: 'boolean' },
      'allow-cancel': { type: 'boolean' },
      'runner-executable': { type: 'string', multiple: true },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'adf web --data-dir DIR (--policy FILE [--runner-executable ID=ABSOLUTE_PATH] | --registry FILE [--allow-run] [--allow-views] [--allow-guidance] [--allow-explore] [--allow-memory [--allow-feedback] [--allow-rsi [--allow-validate] [--allow-publish]]]) [--port N] [--open] [--allow-decisions] [--allow-cancel] [--allow-resume]\n',
    );
    return 0;
  }
  const directory = values['data-dir'];
  if (
    !directory ||
    Boolean(values.policy) === Boolean(values.registry) ||
    (values.registry && values['runner-executable']) ||
    ((values['allow-feedback'] || values['allow-rsi']) && !values['allow-memory']) ||
    ((values['allow-validate'] || values['allow-publish']) && !values['allow-rsi']) ||
    (values.policy &&
      (values['allow-run'] ||
        values['allow-memory'] ||
        values['allow-explore'] ||
        values['allow-guidance'] ||
        values['allow-views']))
  )
    throw new Error(
      'Select --data-dir and either --policy for one run or --registry for a workspace',
    );
  if (values['allow-explore'] && !submitter)
    throw new Error('Exploration requires an owner-supplied ExplorationSubmitter');
  if (values['allow-validate'] && !plans.length)
    throw new Error('Validation requires plans registered by the embedding workflow host');
  const grants = {
    ...(values['allow-rsi'] ? { rsi: true } : {}),
    ...(values['allow-validate'] ? { validate: true } : {}),
    ...(values['allow-publish'] ? { publish: true } : {}),
    run: Boolean(values['allow-run']),
    ...(values.registry && values['allow-memory'] ? { memory: true } : {}),
    ...(values.registry && values['allow-feedback'] ? { feedback: true } : {}),
    ...(values.registry && values['allow-explore'] ? { explore: true } : {}),
    ...(values.registry && values['allow-guidance'] ? { guidance: true } : {}),
    ...(values.registry && values['allow-views'] ? { views: true } : {}),
    resume: Boolean(values['allow-resume']),
    decide: Boolean(values['allow-decisions']),
    cancel: Boolean(values['allow-cancel']),
  };
  const port = Number(values.port ?? 0);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid web port');
  const workflows = new WorkflowRegistry(registrations);
  if (!values.registry && values.policy && loadHostPolicy(values.policy).unisolated)
    throw new Error('Use standalone CLI for unisolated runs');
  const scope = values.registry
    ? await Workspace.open(directory, values.registry, grants.run, workflows)
    : {
        workflows,
        policyPath: values.policy!,
        dataDir: realpathSync(directory),
        runners: parseRunnerFlags(values['runner-executable']),
      };
  const launch = grants.explore ? submitter : undefined;
  const workbench = new Workbench(scope, grants, launch, plans, { previews, histories });
  const legacy: Partial<ReturnType<typeof singleRun>> =
    scope instanceof Workspace ? {} : singleRun(scope, workbench);
  await legacy.status?.();
  const token = randomBytes(32).toString('hex');
  const pending = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const listening = (server.address() as AddressInfo).port;
    const operation = inspectorRequest(request, response, {
      hosts: [`127.0.0.1:${listening}`, `localhost:${listening}`],
      token,
      workbench,
      ...legacy,
    }).catch(() => {
      if (!response.headersSent) send(response, 500, 'Unable to load workspace');
    });
    pending.add(operation);
    void operation.finally(() => pending.delete(operation));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = webSessionUrl((server.address() as AddressInfo).port, token);
  process.stderr.write(`${url}\n`);
  try {
    if (values.open) openBrowser(url);
    await new Promise<void>(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
    await Promise.allSettled(pending);
  }
  return 0;
}
