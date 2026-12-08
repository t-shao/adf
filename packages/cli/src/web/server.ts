import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { RpcResponse } from '@adf/protocol';
import { driverEntry, RpcClient } from '../index.js';

const page = readFileSync(new URL('./static/index.html', import.meta.url));
const script = readFileSync(new URL('./static/app.js', import.meta.url));
const stylesheet = readFileSync(new URL('./static/style.css', import.meta.url));

export interface WebOptions {
  readonly dataDir: string;
  readonly port?: number;
  readonly repositories?: Readonly<Record<string, string>>;
  readonly allowReadRoots?: readonly string[];
  readonly trustedCodexExecutables?: readonly string[];
}

const readMethods = new Set(['inspect', 'events', 'preview', 'compare']);
const mutationMethods = new Set([
  'blob.put',
  'run',
  'fork',
  'submit',
  'retry_step',
  'decide_gate',
  'abort_iteration',
  'cancel',
  'recheck_recovery',
]);

function send(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  type = 'text/plain; charset=utf-8',
) {
  response.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  response.end(body);
}

type HostRoot = { readonly path: string; readonly label: string };

function hostRoots(options: WebOptions): HostRoot[] {
  const roots = [
    { path: options.dataDir, label: '[dataDir]' },
    ...Object.entries(options.repositories ?? {}).map(([id, path]) => ({
      path,
      label: `[repo:${id}]`,
    })),
    ...(options.allowReadRoots ?? []).map((path, index) => ({
      path,
      label: `[allowRoot:${index}]`,
    })),
    { path: homedir(), label: '[home]' },
    { path: tmpdir(), label: '[tmpdir]' },
    { path: '/tmp', label: '[tmpdir]' },
  ];
  return roots
    .flatMap(root => {
      const path = resolve(root.path);
      try {
        return [
          { ...root, path },
          { ...root, path: realpathSync(path) },
        ];
      } catch {
        return [{ ...root, path }];
      }
    })
    .filter(root => root.path !== '/')
    .sort((left, right) => right.path.length - left.path.length);
}

function redactString(value: string, roots: readonly HostRoot[]): string {
  let redacted = value;
  for (const { path, label } of roots) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    redacted = redacted.replace(
      new RegExp(`(^|[^\\w/])${escaped}(?=/|["'<>:\\r\\n]|$)`, 'g'),
      (_, prefix) => prefix + label,
    );
  }
  return redacted.replace(
    /(?<![\w/\]])\/(?:Users|home|Volumes|private|var|tmp)\/[^"'<>\r\n]+/g,
    path => `[host path:${createHash('sha256').update(path).digest('hex').slice(0, 16)}]`,
  );
}

export function redact(value: unknown, roots: readonly HostRoot[]): unknown {
  if (typeof value === 'string') {
    return redactString(value, roots);
  }
  if (Array.isArray(value)) {
    return value.map(child => redact(child, roots));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/launch.?token|workspace.?path|staged.?path|supervisor.?marker|debug.?credentials/i.test(
              key,
            ),
        )
        .map(([key, child]) => [redactString(key, roots), redact(child, roots)]),
    );
  }
  return value;
}

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of request) {
    const chunk = Buffer.from(part);
    length += chunk.length;
    if (length > 4 * 1024 * 1024) {
      throw new Error('Request too large');
    }
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Expected RPC object');
  }
  return input;
}

function equalToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') {
    return false;
  }
  const supplied = Buffer.from(provided);
  const secret = Buffer.from(expected);
  return supplied.length === secret.length && timingSafeEqual(supplied, secret);
}

class WebDriver {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly client: RpcClient) {}

  serialized<Result>(operation: () => Promise<Result>): Promise<Result> {
    const task = this.tail.then(operation);
    this.tail = task.catch(() => undefined);
    return task;
  }

  async call(method: string, params: Record<string, unknown>): Promise<RpcResponse> {
    const response = await this.client.call(method, params);
    if ('error' in response) {
      return response;
    }
    return { ...response, result: await this.client.resolveResult(response.result) };
  }

  async blob(digest: string): Promise<Buffer> {
    const response = await this.client.call('blob.get', { digest });
    if ('error' in response) {
      throw new Error(response.error.message);
    }
    const result = response.result as { stagedPath: string; byteLength: number };
    try {
      const bytes = readFileSync(result.stagedPath);
      if (
        bytes.length !== result.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== digest
      ) {
        throw new Error('Blob verification failed');
      }
      return bytes;
    } finally {
      unlinkSync(result.stagedPath);
    }
  }
}

async function rpc(
  request: IncomingMessage,
  response: ServerResponse,
  driver: WebDriver,
  hosts: string[],
  roots: readonly HostRoot[],
) {
  const input = await requestBody(request);
  const method = input.method;
  if (typeof method !== 'string' || (!readMethods.has(method) && !mutationMethods.has(method))) {
    send(response, 403, 'Forbidden');
    return;
  }
  const params = (input.params ?? {}) as Record<string, unknown>;
  if (
    input.jsonrpc !== '2.0' ||
    !Object.hasOwn(input, 'id') ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params)
  ) {
    send(response, 400, 'Invalid request');
    return;
  }
  if (
    mutationMethods.has(method) &&
    (!hosts.some(host => request.headers.origin === `http://${host}`) ||
      request.headersDistinct.origin?.length !== 1)
  ) {
    send(response, 403, 'Forbidden');
    return;
  }
  if (
    method === 'blob.put' &&
    (Object.hasOwn(params, 'sourcePath') || typeof params.contentBase64 !== 'string')
  ) {
    send(response, 403, 'Forbidden');
    return;
  }
  const result = await driver.serialized(() => driver.call(method, params));
  send(
    response,
    200,
    JSON.stringify(redact({ ...result, id: input.id }, roots)),
    'application/json',
  );
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  driver: WebDriver,
  port: number,
  token: string,
  roots: readonly HostRoot[],
) {
  const path = request.url ?? '';
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (path.startsWith('/api/')) {
    if (
      request.headersDistinct.host?.length !== 1 ||
      request.headersDistinct['x-adf-session-token']?.length !== 1 ||
      !hosts.includes(request.headers.host ?? '') ||
      !equalToken(request.headers['x-adf-session-token'], token)
    ) {
      send(response, 403, 'Forbidden');
      return;
    }
    if (request.method === 'POST' && path === '/api/rpc') {
      await rpc(request, response, driver, hosts, roots);
      return;
    }
    const digest = /^\/api\/blobs\/([a-f0-9]{64})$/.exec(path)?.[1];
    if (request.method === 'GET' && digest) {
      const bytes = await driver.serialized(() => driver.blob(digest));
      response.setHeader('Content-Disposition', `attachment; filename="${digest}.blob"`);
      send(response, 200, bytes, 'application/octet-stream');
      return;
    }
  } else if (request.method === 'GET') {
    if (path === '/') {
      send(response, 200, page, 'text/html; charset=utf-8');
      return;
    }
    if (path === '/app.js') {
      send(response, 200, script, 'text/javascript; charset=utf-8');
      return;
    }
    if (path === '/style.css') {
      send(response, 200, stylesheet, 'text/css; charset=utf-8');
      return;
    }
  }
  send(response, 404, 'Not found');
}

export async function startWebServer(options: WebOptions) {
  const args = ['--data-dir', options.dataDir];
  for (const [id, path] of Object.entries(options.repositories ?? {})) {
    args.push('--repo', `${id}=${path}`);
  }
  for (const root of options.allowReadRoots ?? []) {
    args.push('--allow-read-root', root);
  }
  for (const executable of options.trustedCodexExecutables ?? []) {
    args.push('--codex-executable', executable);
  }
  const roots = hostRoots(options);
  const child = spawn(process.execPath, [driverEntry(), ...args]);
  const client = new RpcClient(child);
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const init = await client
    .call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'adf-web', version: '0.1.0', language: 'typescript' },
    })
    .catch(async error => {
      child.stdin.end();
      await exited;
      throw error;
    });
  if ('error' in init) {
    child.stdin.end();
    await exited;
    throw new Error(init.error.message);
  }
  const driver = new WebDriver(client);
  const sessionToken = randomBytes(32).toString('hex');
  const server = createServer((request, response) => {
    const port = (server.address() as AddressInfo).port;
    void route(request, response, driver, port, sessionToken, roots).catch(() => {
      if (!response.headersSent) {
        send(response, 400, 'Request failed');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  }).catch(async error => {
    child.stdin.end();
    await exited;
    throw error;
  });
  const port = (server.address() as AddressInfo).port;
  process.stderr.write(`http://127.0.0.1:${port}/#token=${sessionToken}\n`);
  return {
    port,
    sessionToken,
    server,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve())),
      );
      child.stdin.end();
      await exited;
    },
  };
}
