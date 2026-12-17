import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BlobStore } from '@adf/runtime';
import { openBrowser, webSessionUrl } from '../browser.js';
import { executeNativeOwner, type NativeOwnerStatus, nativeOutputs } from '../native-workflow.js';
import { hasOwnerSession, send } from './session.js';

const page = readFileSync(new URL('./static/native.html', import.meta.url));
const script = readFileSync(new URL('./static/native.js', import.meta.url));
const stylesheet = readFileSync(new URL('./static/style.css', import.meta.url));
const maxDownloadBytes = 1024 * 1024;

export function nativeSnapshot(status: NativeOwnerStatus) {
  return {
    workflow: status.workflow,
    status: status.status,
    pendingApproval: 'approval' in status && Boolean(status.approval),
    ...('winner' in status && status.winner ? { score: status.winner.score } : {}),
    outputs: nativeOutputs(status).map(({ label, ref }) => ({ label, digest: ref.digest })),
  };
}

export async function nativeWebRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: {
    hosts: readonly string[];
    token: string;
    status(): Promise<NativeOwnerStatus>;
    artifact(digest: string): Buffer;
  },
) {
  if (
    request.headersDistinct.host?.length !== 1 ||
    !options.hosts.includes(request.headers.host ?? '')
  )
    return send(response, 403, 'Forbidden');
  if (request.method !== 'GET') return send(response, 405, 'Read-only viewer');
  const path = request.url;
  if (path === '/') return send(response, 200, page, 'text/html; charset=utf-8');
  if (path === '/native.js') return send(response, 200, script, 'text/javascript; charset=utf-8');
  if (path === '/style.css') return send(response, 200, stylesheet, 'text/css; charset=utf-8');
  if (!hasOwnerSession(request, options.hosts, options.token))
    return send(response, 403, 'Forbidden');
  const sha = /^\/api\/native\/artifact\/([a-f0-9]{64})$/.exec(path ?? '')?.[1];
  if (path !== '/api/native/status' && !sha) return send(response, 404, 'Not found');
  try {
    const status = await options.status();
    if (!sha)
      return send(response, 200, JSON.stringify(nativeSnapshot(status)), 'application/json');
    if (!nativeOutputs(status).some(({ ref }) => ref.digest === sha))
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
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write('adf native web --data-dir DIR --policy FILE [--port N] [--open]\n');
    return 0;
  }
  if (!values['data-dir'] || !values.policy)
    throw new Error('native web requires --data-dir and --policy');
  const directory = realpathSync(values['data-dir']);
  const marker = lstatSync(join(directory, 'native-owner.json'));
  if (!marker.isFile()) throw new Error('Not a native workflow directory');
  const policyPath = values.policy;
  const readStatus = () => executeNativeOwner({ action: 'status', policyPath, dataDir: directory });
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
      artifact: sha => new BlobStore(directory).read(sha, maxDownloadBytes + 1),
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
