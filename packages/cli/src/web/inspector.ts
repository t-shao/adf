import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { BlobStore, reviewAgent } from '@adf/runtime/host';
import { openBrowser, webSessionUrl } from '../browser.js';
import {
  executeWorkflowHost,
  parseRunnerFlags,
  type WorkflowHostStatus,
  workflowOutputs,
} from '../workflow-host.js';
import { exactOrigin, hasOwnerSession, send } from './session.js';

const page = readFileSync(new URL('./static/inspector.html', import.meta.url));
const script = readFileSync(new URL('./static/inspector.js', import.meta.url));
const stylesheet = readFileSync(new URL('./static/style.css', import.meta.url));
const maxDownloadBytes = 1024 * 1024;

export function inspectorSnapshot(status: WorkflowHostStatus) {
  return {
    workflow: status.workflow,
    status: status.status,
    executions: status.executions,
    ...(status.releases ? { releases: status.releases } : {}),
    ...(status.memory && status.memoryActivity
      ? {
          memory: {
            partial: status.memoryActivity.partial,
            roles: Object.entries(status.memory.roles).map(([role, snapshot]) => ({
              role,
              entries: snapshot.entries,
              retrieval: snapshot.retrieval,
              suggestions: snapshot.suggestions,
              corrections: snapshot.corrections,
              ...status.memoryActivity?.roles[role],
            })),
          },
        }
      : {}),
    ...(status.nextStage ? { nextStage: status.nextStage } : {}),
    pendingApproval: 'approval' in status && Boolean(status.approval),
    ...('winner' in status && status.winner ? { score: status.winner.score } : {}),
    outputs: workflowOutputs(status).map(({ label, ref }) => ({ label, digest: ref.digest })),
  };
}

type ReviewDecision = 'approve' | 'reject';

function availableApproval(status: WorkflowHostStatus) {
  if (!('approval' in status) || !status.approval?.id) return undefined;
  const { id, diagnosis, value } = status.approval;
  if (diagnosis) return { approval: id, diagnosis: diagnosis.digest };
  const runner = reviewAgent(value);
  if (!runner) return undefined;
  const preview = value as Record<string, unknown>;
  if (
    typeof preview.step !== 'string' ||
    typeof preview.model !== 'string' ||
    typeof preview.permissions !== 'string' ||
    typeof preview.prompt !== 'string' ||
    (preview.skills !== undefined &&
      (!Array.isArray(preview.skills) ||
        !preview.skills.every(item => typeof item === 'string'))) ||
    !Array.isArray(preview.inputs) ||
    !preview.inputs.every(item => typeof item === 'string') ||
    !Array.isArray(preview.memories) ||
    !preview.memories.every(item => typeof item === 'string')
  )
    return undefined;
  return {
    approval: id,
    agent: {
      runner,
      step: preview.step,
      model: preview.model,
      permissions: preview.permissions,
      prompt: preview.prompt,
      ...(preview.skills ? { skills: preview.skills as string[] } : {}),
      inputs: preview.inputs as string[],
      memories: preview.memories as string[],
    },
  };
}

async function readDecision(request: IncomingMessage) {
  if (request.headers['content-type'] !== 'application/json') return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024) return undefined;
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 2 ||
    !('approval' in value) ||
    typeof value.approval !== 'string' ||
    value.approval.length === 0 ||
    value.approval.length > 200 ||
    !('decision' in value) ||
    (value.decision !== 'approve' && value.decision !== 'reject')
  )
    return undefined;
  return { approval: value.approval, decision: value.decision as ReviewDecision };
}

export async function inspectorRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: {
    hosts: readonly string[];
    token: string;
    status(): Promise<WorkflowHostStatus>;
    artifact(digest: string): Buffer;
    cancel?(): Promise<WorkflowHostStatus>;
    decide?(approval: string, decision: ReviewDecision): Promise<WorkflowHostStatus>;
  },
) {
  if (
    request.headersDistinct.host?.length !== 1 ||
    !options.hosts.includes(request.headers.host ?? '')
  )
    return send(response, 403, 'Forbidden');
  const path = request.url;
  if (request.method === 'POST' && path === '/api/workflow/decide' && options.decide) {
    if (!hasOwnerSession(request, options.hosts, options.token) || !exactOrigin(request))
      return send(response, 403, 'Forbidden');
    let input: Awaited<ReturnType<typeof readDecision>>;
    try {
      input = await readDecision(request);
    } catch {
      return send(response, 400, 'Invalid decision');
    }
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
  if (path === '/') return send(response, 200, page, 'text/html; charset=utf-8');
  if (path === '/inspector.js')
    return send(response, 200, script, 'text/javascript; charset=utf-8');
  if (path === '/style.css') return send(response, 200, stylesheet, 'text/css; charset=utf-8');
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
      approval?.diagnosis !== sha &&
      !workflowOutputs(status).some(({ ref }) => ref.digest === sha)
    )
      return send(response, 404, 'Not found');
    const output = options.artifact(sha);
    if (output.byteLength > maxDownloadBytes)
      return send(response, 413, 'Use the CLI for this file');
    response.setHeader('Content-Disposition', 'attachment; filename="adf-output"');
    return send(response, 200, output, 'application/octet-stream');
  } catch {
    return send(response, 409, 'The run is unavailable right now. Check the local CLI.');
  }
}

export async function serveInspector(args: readonly string[]) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'data-dir': { type: 'string' },
      policy: { type: 'string' },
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
      `adf web --data-dir DIR --policy FILE [--port N] [--open] [--allow-decisions] [--allow-cancel] [--runner-executable ID=ABSOLUTE_PATH]\n`,
    );
    return 0;
  }
  if (!values['data-dir'] || !values.policy)
    throw new Error('web requires --data-dir and --policy');
  const directory = realpathSync(values['data-dir']);
  const owner = {
    policyPath: values.policy,
    dataDir: directory,
    runners: parseRunnerFlags(values['runner-executable']),
  };
  const readStatus = () => executeWorkflowHost({ action: 'status', ...owner });
  await readStatus();
  const port = Number(values.port ?? 0);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid web port');
  const token = randomBytes(32).toString('hex');
  const server = createServer((request, response) => {
    const listening = (server.address() as AddressInfo).port;
    void inspectorRequest(request, response, {
      hosts: [`127.0.0.1:${listening}`, `localhost:${listening}`],
      token,
      status: readStatus,
      ...(values['allow-cancel']
        ? { cancel: () => executeWorkflowHost({ action: 'cancel', ...owner }) }
        : {}),
      ...(values['allow-decisions']
        ? {
            decide: (approval: string, decision: ReviewDecision) =>
              executeWorkflowHost({
                action: 'decide',
                ...owner,
                approval,
                decision,
              }),
          }
        : {}),
      artifact: sha => new BlobStore(directory, [], true).read(sha, maxDownloadBytes + 1),
    });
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
  }
  return 0;
}
