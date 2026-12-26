import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RpcFault } from '@adf/protocol';
import type { DashboardUpdate, RunSummary } from './contracts.js';
import { send } from './session.js';
import type { Workbench } from './workbench.js';

export const maxDownloadBytes = 1024 * 1024;
export function attachment(response: ServerResponse, bytes: Buffer) {
  if (bytes.byteLength > maxDownloadBytes) return send(response, 413, 'Use the CLI for this file');
  response.setHeader('Content-Disposition', 'attachment; filename="adf-output"');
  return send(response, 200, bytes, 'application/octet-stream');
}

export async function jsonBody(request: IncomingMessage, limit = 1024) {
  if (request.headers['content-type'] !== 'application/json') return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return;
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

export function readChoice(value: Record<string, unknown>) {
  const { approval, decision } = value;
  if (
    typeof approval !== 'string' ||
    approval.length === 0 ||
    approval.length > 200 ||
    (decision !== 'approve' && decision !== 'reject')
  )
    return;
  return { approval, decision: decision as 'approve' | 'reject' };
}

function json(response: ServerResponse, value: unknown, status = 200) {
  return send(response, status, JSON.stringify(value), 'application/json');
}

// A revision only compresses the response. Re-read every binding and grant before
// comparing. One weak index per workbench, with full responses for stale tabs.
const snapshots = new WeakMap<
  Workbench,
  {
    revision: string;
    positions: WeakMap<RunSummary, number>;
    count: number;
  }
>();

async function dashboard(app: Workbench, request: IncomingMessage, response: ServerResponse) {
  const data = await app.dashboard();
  const revision = request.headers['x-adf-dashboard'];
  if (!revision) return json(response, data);

  const previous = snapshots.get(app);
  const update: DashboardUpdate = { ...data };
  if (previous) {
    const matches = previous.revision === revision;
    const rows = data.runs.map(run => previous.positions.get(run) ?? run);
    if (rows.length === previous.count && rows.every((row, index) => row === index)) {
      response.setHeader('x-adf-dashboard', previous.revision);
      return json(response, matches ? { ...data, runs: null } : data);
    }
    if (matches) update.runs = rows;
  }
  const next = randomUUID();
  snapshots.set(app, {
    revision: next,
    count: data.runs.length,
    positions: new WeakMap(data.runs.map((run, index) => [run, index])),
  });
  response.setHeader('x-adf-dashboard', next);
  return json(response, update);
}

async function dispatch(request: IncomingMessage, response: ServerResponse, app: Workbench) {
  const path = request.url ?? '';
  // Recorded handles live outside the native hex namespace. Only the
  // read, history and compare routes may address them.
  const match = /^\/api\/workspace\/runs\/(current|[0-9a-fh][0-9a-f]{23})(?:\/(.*))?$/.exec(path);
  const id = match?.[1];
  const operation = match?.[2];
  if (request.method === 'GET') {
    if (path === '/api/workspace') return dashboard(app, request, response);
    if (!app.isSingle && path === '/api/workspace/workflows')
      return json(response, await app.workflows());
    if (!id) return send(response, 404, 'Not found');
    if (!operation || operation === 'history')
      return json(response, await app.read(id, operation === 'history'));
    const other = /^compare\/([0-9a-fh][0-9a-f]{23})$/.exec(operation)?.[1];
    if (other) return json(response, await app.compare(id, other));
    if (id.startsWith('h')) return send(response, 404, 'Not found');
    const sha = /^artifact\/([0-9a-f]{64})$/.exec(operation)?.[1];
    if (sha) return attachment(response, await app.artifact(id, sha, maxDownloadBytes));
    return send(response, 404, 'Not found');
  }
  if (id?.startsWith('h')) return send(response, 405, 'Method not allowed');
  if (request.method === 'POST' && path === '/api/workspace/learning' && app.grants.memory) {
    const query = await jsonBody(request).catch(() => undefined);
    if (!query) return send(response, 400, 'Invalid query');
    return json(response, await app.learning(query));
  }
  if (request.method === 'POST' && path === '/api/workspace/feedback' && app.grants.feedback) {
    const body = await jsonBody(request, 16 * 1024).catch(() => undefined);
    if (!body) return send(response, 400, 'Invalid feedback');
    return json(response, await app.feedback(body));
  }
  if (request.method === 'POST' && path.startsWith('/api/workspace/rsi/') && app.grants.rsi) {
    const body = await jsonBody(request, 4096).catch(() => undefined);
    if (!body) return send(response, 400, 'Invalid request');
    if (path === '/api/workspace/rsi/change') return json(response, await app.change(body));
    if (path === '/api/workspace/rsi/validate' && app.grants.validate)
      return json(response, await app.validate(body));
    if (path === '/api/workspace/rsi/decide' && app.grants.publish)
      return json(response, app.decide(body));
    return send(response, 405, 'Method not allowed');
  }
  if (request.method === 'POST' && path === '/api/workspace/analysis') {
    const body = await jsonBody(request, 64 * 1024).catch(() => undefined);
    if (!body || Object.keys(body).some(key => key !== 'view' && key !== 'pair'))
      return send(response, 400, 'Invalid analysis');
    return json(response, await app.analyze(body.view, body.pair));
  }
  if (request.method === 'POST' && path === '/api/workspace/views' && app.grants.views) {
    const body = await jsonBody(request, 64 * 1024).catch(() => undefined);
    if (!body || Object.keys(body).length !== 1) return send(response, 400, 'Invalid view');
    return json(response, app.saveView(body.view));
  }
  if (request.method === 'POST' && id && operation === 'explore' && app.grants.explore) {
    const body = await jsonBody(request, 4096).catch(() => undefined);
    if (!body) return send(response, 400, 'Invalid exploration');
    return json(response, await app.explore(id, body), 202);
  }
  if (request.method === 'POST' && id && operation === 'suggest' && app.grants.guidance) {
    const body = await jsonBody(request, 4096).catch(() => undefined);
    if (
      !body ||
      typeof body.key !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(body.key) ||
      typeof body.text !== 'string' ||
      (body.role !== undefined && typeof body.role !== 'string') ||
      Object.keys(body).some(key => !['key', 'text', 'role'].includes(key))
    )
      return send(response, 400, 'Invalid suggestion');
    return json(response, await app.suggest(id, `web/v1/${body.key}`, body.text, body.role));
  }
  const action = path === '/api/workspace/runs' ? 'run' : operation;
  if (
    request.method !== 'POST' ||
    (action !== 'run' && action !== 'resume' && action !== 'cancel' && action !== 'decide') ||
    !app.grants[action] ||
    (action === 'run' && id)
  )
    return send(response, 405, 'Method not allowed');
  const body = await jsonBody(request).catch(() => undefined);
  if (!body) return send(response, 400, 'Invalid body');
  const length = Object.keys(body).length;
  if (action === 'resume' || action === 'cancel') {
    if (!id || length !== 0) return send(response, 400, 'Unexpected input');
    await app.act(id, action);
    return json(response, { id });
  }
  const rerun = action === 'run' && body.rerunOf !== undefined;
  if (rerun && (typeof body.rerunOf !== 'string' || !/^[0-9a-f]{24}$/.test(body.rerunOf)))
    return send(response, 400, 'Invalid rerun source');
  if (
    length !== (rerun ? 4 : 3) ||
    typeof body.key !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(body.key)
  )
    return send(response, 400, 'Invalid request');
  const key = `web/v1/${body.key}`;
  if (action === 'run' && typeof body.profile === 'string' && typeof body.revision === 'string') {
    return app.start(
      body.profile,
      body.revision,
      key,
      run => json(response, { id: run }, 202),
      typeof body.rerunOf === 'string' ? body.rerunOf : undefined,
    );
  }
  const choice = readChoice(body);
  if (action === 'decide' && id && choice) {
    await app.act(id, 'decide', { ...choice, key });
    return json(response, { id });
  }
  return send(response, 400, 'Invalid request');
}

export async function workspaceRequest(
  request: IncomingMessage,
  response: ServerResponse,
  app: Workbench,
) {
  try {
    await dispatch(request, response, app);
  } catch (error) {
    // A run may already have been acknowledged. Its binding remains available for reconciliation.
    if (response.headersSent || response.destroyed) return;
    const code = error instanceof RpcFault ? error.rpcError.data?.code : undefined;
    if (code === 'blob_not_found' || code === 'run_not_found')
      return send(response, 404, 'Not found');
    if (
      code === 'validation_failed' &&
      error instanceof Error &&
      error.message === 'blob_size_exceeded'
    )
      return send(response, 413, 'Use the CLI for this file');
    if (code === 'invalid_params') return send(response, 400, 'Invalid request');
    if (code === 'driver_busy') return json(response, { error: 'busy' }, 409);
    if (code === 'idempotency_conflict') return json(response, { error: 'conflict' }, 409);
    if (code === 'stale_conflict') return json(response, { error: 'stale' }, 409);
    return json(response, { error: 'unconfirmed' }, 409);
  }
}
