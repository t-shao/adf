import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BlobStore } from '@adf/runtime/native-owner';
import { openBrowser, webSessionUrl } from '../browser.js';
import { executeNativeOwner, type NativeOwnerStatus, nativeOutputs } from '../native-workflow.js';
import { exactOrigin, hasOwnerSession, send } from './session.js';

const page = readFileSync(new URL('./static/native.html', import.meta.url));
const script = readFileSync(new URL('./static/native.js', import.meta.url));
const stylesheet = readFileSync(new URL('./static/style.css', import.meta.url));
const maxDownloadBytes = 1024 * 1024;

export function nativeSnapshot(status: NativeOwnerStatus) {
  return {
    workflow: status.workflow,
    status: status.status,
    executions: status.executions,
    ...(status.nextStage ? { nextStage: status.nextStage } : {}),
    pendingApproval: 'approval' in status && Boolean(status.approval),
    ...('winner' in status && status.winner ? { score: status.winner.score } : {}),
    outputs: nativeOutputs(status).map(({ label, ref }) => ({ label, digest: ref.digest })),
  };
}

type ReviewDecision = 'approve' | 'reject';

function availableApproval(status: NativeOwnerStatus) {
  if (!('approval' in status) || !status.approval?.id) return undefined;
  const { id, diagnosis, value } = status.approval;
  if (diagnosis) return { approval: id, diagnosis: diagnosis.digest };
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'codex_execution')
    return undefined;
  const preview = value as Record<string, unknown>;
  if (
    typeof preview.step !== 'string' ||
    typeof preview.model !== 'string' ||
    typeof preview.permissions !== 'string' ||
    typeof preview.prompt !== 'string' ||
    !Array.isArray(preview.inputs) ||
    !preview.inputs.every(item => typeof item === 'string') ||
    !Array.isArray(preview.memories) ||
    !preview.memories.every(item => typeof item === 'string')
  )
    return undefined;
  return {
    approval: id,
    codex: {
      step: preview.step,
      model: preview.model,
      permissions: preview.permissions,
      prompt: preview.prompt,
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

export async function nativeWebRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: {
    hosts: readonly string[];
    token: string;
    status(): Promise<NativeOwnerStatus>;
    artifact(digest: string): Buffer;
    cancel?(): Promise<NativeOwnerStatus>;
    decide?(approval: string, decision: ReviewDecision): Promise<NativeOwnerStatus>;
  },
) {
  if (
    request.headersDistinct.host?.length !== 1 ||
    !options.hosts.includes(request.headers.host ?? '')
  )
    return send(response, 403, 'Forbidden');
  const path = request.url;
  if (request.method === 'POST' && path === '/api/native/decide' && options.decide) {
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
      return send(response, 200, JSON.stringify(nativeSnapshot(status)), 'application/json');
    } catch {
      return send(response, 409, 'Decision not confirmed. Refresh status before retrying.');
    }
  }
  if (request.method === 'POST' && path === '/api/native/cancel' && options.cancel) {
    if (!hasOwnerSession(request, options.hosts, options.token) || !exactOrigin(request))
      return send(response, 403, 'Forbidden');
    if (
      request.headers['transfer-encoding'] ||
      Number(request.headers['content-length'] ?? 0) !== 0
    )
      return send(response, 400, 'Unexpected cancellation input');
    try {
      const status = await options.cancel();
      return send(response, 200, JSON.stringify(nativeSnapshot(status)), 'application/json');
    } catch {
      return send(response, 409, 'Cancellation not confirmed. Refresh status.');
    }
  }
  if (request.method !== 'GET') return send(response, 405, 'Method not allowed');
  if (path === '/') return send(response, 200, page, 'text/html; charset=utf-8');
  if (path === '/native.js') return send(response, 200, script, 'text/javascript; charset=utf-8');
  if (path === '/style.css') return send(response, 200, stylesheet, 'text/css; charset=utf-8');
  if (!hasOwnerSession(request, options.hosts, options.token))
    return send(response, 403, 'Forbidden');
  const sha = /^\/api\/native\/artifact\/([a-f0-9]{64})$/.exec(path ?? '')?.[1];
  if (path !== '/api/native/status' && !sha) return send(response, 404, 'Not found');
  try {
    const status = await options.status();
    const approval = options.decide ? availableApproval(status) : undefined;
    if (!sha) {
      const snapshot = {
        ...nativeSnapshot(status),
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
    if (approval?.diagnosis !== sha && !nativeOutputs(status).some(({ ref }) => ref.digest === sha))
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

export async function executeNativeWeb(args: readonly string[]) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'data-dir': { type: 'string' },
      policy: { type: 'string' },
      port: { type: 'string' },
      open: { type: 'boolean' },
      'allow-decisions': { type: 'boolean' },
      'allow-cancel': { type: 'boolean' },
      'codex-executable': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'adf web --data-dir DIR --policy FILE [--port N] [--open] [--allow-decisions] [--allow-cancel] [--codex-executable ABSOLUTE_PATH]\n',
    );
    return 0;
  }
  if (!values['data-dir'] || !values.policy)
    throw new Error('native web requires --data-dir and --policy');
  const directory = realpathSync(values['data-dir']);
  const marker = lstatSync(join(directory, 'native-owner.json'));
  if (!marker.isFile()) throw new Error('Not a native workflow directory');
  const codexExecutable = values['codex-executable'];
  const owner = {
    policyPath: values.policy,
    dataDir: directory,
    ...(codexExecutable ? { codexExecutable } : {}),
  };
  const readStatus = () => executeNativeOwner({ action: 'status', ...owner });
  await readStatus();
  const port = Number(values.port ?? 0);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new Error('Invalid native web port');
  const token = randomBytes(32).toString('hex');
  const server = createServer((request, response) => {
    const listening = (server.address() as AddressInfo).port;
    void nativeWebRequest(request, response, {
      hosts: [`127.0.0.1:${listening}`, `localhost:${listening}`],
      token,
      status: readStatus,
      ...(values['allow-cancel']
        ? { cancel: () => executeNativeOwner({ action: 'cancel', ...owner }) }
        : {}),
      ...(values['allow-decisions']
        ? {
            decide: (approval: string, decision: ReviewDecision) =>
              executeNativeOwner({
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
