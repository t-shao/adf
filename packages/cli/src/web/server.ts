import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { InitializeResult, RpcResponse } from '@adf/protocol';
import { deploymentOf, loadHostPolicy } from '@adf/runtime';
import { webSessionUrl } from '../browser.js';
import { driverEntry, RpcClient } from '../index.js';

const page = readFileSync(new URL('./static/index.html', import.meta.url));
const script = readFileSync(new URL('./static/app.js', import.meta.url));
const stylesheet = readFileSync(new URL('./static/style.css', import.meta.url));
const MAX_RPC_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_BLOB_PREVIEW_BYTES = 16 * 1024;

export interface WebOptions {
  readonly dataDir: string;
  readonly port?: number;
  readonly repositories?: Readonly<Record<string, string>>;
  readonly allowReadRoots?: readonly string[];
  readonly trustedCodexExecutables?: readonly string[];
  readonly trustedAgyExecutables?: readonly string[];
  readonly policyPath?: string;
}

const readMethods = new Set(['inspect', 'events', 'preview', 'compare']);
const mutationMethods = new Set([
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

type HostRoot = { readonly path: string; readonly label: string; readonly executable?: true };

function hostRoots(options: WebOptions): HostRoot[] {
  const roots: HostRoot[] = [
    { path: options.dataDir, label: '[dataDir]' },
    ...Object.entries(options.repositories ?? {}).map(([id, path]) => ({
      path,
      label: `[repo:${id}]`,
    })),
    ...(options.allowReadRoots ?? []).map((path, index) => ({
      path,
      label: `[allowRoot:${index}]`,
    })),
    ...(options.trustedCodexExecutables ?? []).map(
      (path, index): HostRoot => ({
        path,
        label: `[codex-executable:${index}]`,
        executable: true,
      }),
    ),
    ...(options.trustedAgyExecutables ?? []).map(
      (path, index): HostRoot => ({
        path,
        label: `[agy-executable:${index}]`,
        executable: true,
      }),
    ),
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

// Keep assignment matching and recursive object-key filtering in sync.
// The anchored key pattern is deliberately limited to credential names,
// not ordinary workflow fields such as idempotencyKey or testSet.
const credentialName =
  '(?:ADF_DEBUG_[A-Z0-9_]+|CODEX_HOME|AGY_HOME|(?:[A-Z0-9_-]+[_-])?(?:API[_ .-]?KEY|ACCESS[_ .-]?TOKEN|AUTH[_ .-]?TOKEN|REFRESH[_ .-]?TOKEN|ID[_ .-]?TOKEN|SESSION[_ .-]?TOKEN|BEARER(?:[_.-]?|[ \\t]+)TOKEN|LAUNCH[_ .-]?TOKEN|DEBUG[_ .-]?CREDENTIALS|PASSWORD|SECRET))';
const credentialKey = new RegExp(`^${credentialName}$`, 'i');
// Treat previously redacted literal secrets as indivisible parts of an
// unquoted token, even when a marker occurs between a prefix and a suffix.
const credentialMarker = String.raw`\[redacted credential\]`;
const credentialValue = String.raw`(?:${credentialMarker}|(?!${credentialMarker})[^\s"',;])+`;
const bearerValue = String.raw`Bearer[ \t]+${credentialValue}`;
function quotedCredentialValue(quote: '"' | "'"): string {
  // A missing closing quote or dangling escape must not expose the rest of the line.
  return String.raw`${quote}(?:\\[^\r\n]|[^${quote}\\\r\n])*\\?${quote}?`;
}
// Empty assignments must not consume the next line's credential key.
const credentialAssignment = new RegExp(
  String.raw`\b(${credentialName})["']?[ \t]*[:=][ \t]*(?:${quotedCredentialValue('"')}|${quotedCredentialValue("'")}|${bearerValue}|${credentialValue})?`,
  'gi',
);
const standaloneCredential = new RegExp(
  String.raw`\b(?:Bearer[ \t]+(?!token["']?[ \t]*[:=])${credentialValue}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]+|ghp_[0-9A-Za-z]{20,}|glpat-[0-9A-Za-z_-]{16,}|xox[bpas]-[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{12,})`,
  'gi',
);

const hostPathPrefix = String.raw`(^|(?<![\w/.-])(?:[a-zA-Z][\w+.-]*://|-[a-zA-Z][\w-]*)|[^\w/])`;

function redactString(
  value: string,
  roots: readonly HostRoot[],
  secrets: readonly string[] = [],
): string {
  let redacted = value;
  for (const secret of secrets) redacted = redacted.replaceAll(secret, '[redacted credential]');
  for (const { path, label, executable } of roots) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // A directory path can continue after a space, as in "/tmp/project two/file.cpp",
    // whereas another CLI option (" -L...") or line end terminates the root token.
    const end = executable
      ? String.raw`(?=/|[\s"'<>:;,?#)\]}]|$)`
      : String.raw`(?=/|["'<>:;,?#)\]}\r\n]|[ \t]+(?=-)|[ \t]*$)`;
    redacted = redacted.replace(
      new RegExp(`${hostPathPrefix}${escaped}${end}`, 'g'),
      (_, prefix) => prefix + label,
    );
  }
  // Assignment keys such as "Bearer token:" must be matched before the
  // standalone token pattern, which otherwise consumes only the key prefix.
  redacted = redacted.replace(credentialAssignment, '$1=[redacted]');
  redacted = redacted.replace(standaloneCredential, '[redacted credential]');
  return redacted.replace(
    /(?<![\w/\]])\/(?:Users|home|Volumes|private|var|tmp)\/[^"'<>\r\n]+/g,
    path => `[host path:${createHash('sha256').update(path).digest('hex').slice(0, 16)}]`,
  );
}

export function redact(
  value: unknown,
  roots: readonly HostRoot[],
  secrets: readonly string[] = [],
): unknown {
  if (typeof value === 'string') {
    return redactString(value, roots, secrets);
  }
  if (Array.isArray(value)) {
    return value.map(child => redact(child, roots, secrets));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/launch.?token|workspace.?path|staged.?path|supervisor.?marker|debug.?credentials/i.test(
              key,
            ) && !credentialKey.test(key),
        )
        .map(([key, child]) => [redactString(key, roots, secrets), redact(child, roots, secrets)]),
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
    if (length > MAX_RPC_REQUEST_BYTES) {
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

function utf8CompletionBytes(chunk: Buffer): number {
  let leadIndex = chunk.length - 1;
  while (leadIndex >= 0 && chunk.length - leadIndex <= 3 && (chunk[leadIndex]! & 0xc0) === 0x80) {
    leadIndex--;
  }
  const lead = chunk[leadIndex];
  if (lead === undefined || lead < 0xc2 || lead > 0xf4) return 0;
  let width = 2;
  if (lead >= 0xf0) width = 4;
  else if (lead >= 0xe0) width = 3;
  return Math.max(0, width - (chunk.length - leadIndex));
}

function decodePreviewText(chunk: Buffer, tail: Buffer): string | undefined {
  if (chunk.some(byte => byte === 127 || (byte < 32 && ![9, 10, 13].includes(byte)))) {
    return undefined;
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const text = decoder.decode(chunk, { stream: true });
    // Validate only bytes needed to complete the last codepoint, not unrelated tail bytes.
    return text + decoder.decode(tail.subarray(0, utf8CompletionBytes(chunk)));
  } catch {
    return undefined;
  }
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

  async blobPreview(digest: string) {
    const response = await this.client.call('blob.get', { digest });
    if ('error' in response) return { error: response.error };
    const result = response.result as { stagedPath: string; byteLength: number };
    try {
      const fd = openSync(result.stagedPath, 'r');
      const buffer = Buffer.alloc(MAX_BLOB_PREVIEW_BYTES + 3);
      let length: number;
      try {
        length = readSync(fd, buffer, 0, buffer.length, 0);
      } finally {
        closeSync(fd);
      }
      const chunk = buffer.subarray(0, Math.min(length, MAX_BLOB_PREVIEW_BYTES));
      const tail = buffer.subarray(chunk.length, length);
      const truncated = result.byteLength > MAX_BLOB_PREVIEW_BYTES;
      const text = decodePreviewText(chunk, tail);
      if (text === undefined) {
        return {
          text: 'Binary artifact — use authenticated download.',
          truncated: true,
          binary: true,
        };
      }
      const lines = text.split('\n');
      // Drop a partial last line to avoid disclosing a truncated credential.
      if (truncated) lines.pop();
      return {
        text: lines.slice(0, 200).join('\n'),
        truncated: truncated || lines.length > 200,
        binary: false,
      };
    } finally {
      unlinkSync(result.stagedPath);
    }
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
  roots: readonly HostRoot[],
  secrets: readonly string[],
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
  if (mutationMethods.has(method) && !exactOrigin(request)) {
    send(response, 403, 'Forbidden');
    return;
  }
  const result = await driver.serialized(() => driver.call(method, params));
  send(
    response,
    200,
    JSON.stringify(redact({ ...result, id: input.id }, roots, secrets)),
    'application/json',
  );
}

interface RouteContext {
  driver: WebDriver;
  hosts: string[];
  token: string;
  roots: readonly HostRoot[];
  secrets: readonly string[];
}

function exactOrigin(request: IncomingMessage): boolean {
  return (
    request.headersDistinct.origin?.length === 1 &&
    request.headers.origin === `http://${request.headers.host}`
  );
}

type BlobPreview = { text: string; truncated: boolean; binary: boolean };

function displayPreview(result: BlobPreview, context: RouteContext): BlobPreview {
  const text = redactString(result.text, context.roots, context.secrets);
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_BLOB_PREVIEW_BYTES) return { ...result, text };
  return {
    ...result,
    text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, MAX_BLOB_PREVIEW_BYTES),
      { stream: true },
    ),
    truncated: true,
  };
}

async function apiRoute(request: IncomingMessage, response: ServerResponse, context: RouteContext) {
  const { driver, hosts, token, roots, secrets } = context;
  if (
    request.headersDistinct.host?.length !== 1 ||
    request.headersDistinct['x-adf-session-token']?.length !== 1 ||
    !hosts.includes(request.headers.host ?? '') ||
    !equalToken(request.headers['x-adf-session-token'], token)
  ) {
    send(response, 403, 'Forbidden');
    return;
  }
  if (request.headers.origin !== undefined && !exactOrigin(request)) {
    send(response, 403, 'Forbidden');
    return;
  }
  const path = request.url ?? '';
  if (request.method === 'POST' && path === '/api/rpc') {
    await rpc(request, response, driver, roots, secrets);
    return;
  }
  const previewDigest = /^\/api\/blobs\/([a-f0-9]{64})\/preview$/.exec(path)?.[1];
  if (request.method === 'GET' && previewDigest) {
    const result = await driver.serialized(() => driver.blobPreview(previewDigest));
    const display = result.error
      ? redact({ error: result.error }, roots, secrets)
      : displayPreview(result, context);
    send(response, result.error ? 400 : 200, JSON.stringify(display), 'application/json');
    return;
  }
  const digest = /^\/api\/blobs\/([a-f0-9]{64})$/.exec(path)?.[1];
  if (request.method === 'GET' && digest) {
    const bytes = await driver.serialized(() => driver.blob(digest));
    response.setHeader('Content-Disposition', `attachment; filename="${digest}.blob"`);
    send(response, 200, bytes, 'application/octet-stream');
    return;
  }
  send(response, 404, 'Not found');
}

async function route(request: IncomingMessage, response: ServerResponse, context: RouteContext) {
  const path = request.url ?? '';
  if (path.startsWith('/api/')) {
    await apiRoute(request, response, context);
    return;
  }
  if (request.method === 'GET') {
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

function credentialSecrets(entries: readonly (readonly [string, string])[]): string[] {
  const secrets = new Set<string>();
  for (const [name, value] of entries) {
    if (!value) continue;
    const credentialHome = name === 'CODEX_HOME' || name === 'AGY_HOME';
    if (credentialHome && value === '/') continue;
    secrets.add(value);
    if (credentialHome) {
      // A diagnostic may contain the resolved path rather than the configured
      // alias. Keep both for redaction, without modifying Driver credentials.
      try {
        const resolved = realpathSync(value);
        if (resolved !== '/') secrets.add(resolved);
      } catch {
        // The configured spelling still needs redaction if the path is absent.
      }
    }
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

function policySnapshot(path: string | undefined) {
  if (!path) {
    return {
      secrets: [],
      path: undefined,
      deployment: 'standard' as const,
      cleanup: () => {},
    };
  }
  const directory = mkdtempSync(join(tmpdir(), 'adf-web-policy-'));
  const snapshotPath = join(directory, 'policy.json');
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  try {
    writeFileSync(snapshotPath, readFileSync(path), { mode: 0o600, flag: 'wx' });
    // Consent lives beside the policy; the Driver child must see the same pair.
    const consent = join(dirname(path), 'consent.json');
    if (existsSync(consent)) {
      writeFileSync(join(directory, 'consent.json'), readFileSync(consent), {
        mode: 0o600,
        flag: 'wx',
      });
    }
    const policy = loadHostPolicy(snapshotPath);
    const credentials = policy.debugCredentials;
    const secrets = credentialSecrets([
      ...Object.entries(credentials.codex ?? {}),
      ...Object.entries(credentials.agy ?? {}),
    ]);
    const deployment = deploymentOf(policy);
    return {
      secrets,
      path: snapshotPath,
      deployment,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function ownsDriver(dataDir: string, pid: number | undefined): boolean {
  try {
    return (
      pid !== undefined &&
      JSON.parse(readFileSync(join(dataDir, 'driver.lock'), 'utf8')).pid === pid
    );
  } catch {
    return false;
  }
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
  for (const executable of options.trustedAgyExecutables ?? []) {
    args.push('--agy-executable', executable);
  }
  const roots = hostRoots(options);
  const snapshot = policySnapshot(options.policyPath);
  if (snapshot.path) args.push('--policy', snapshot.path);
  const child = spawn(process.execPath, [driverEntry(), ...args]);
  const client = new RpcClient(child);
  const exited = new Promise<void>(resolve =>
    child.once('close', () => {
      snapshot.cleanup();
      resolve();
    }),
  );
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
  const deployment = (init.result as InitializeResult).deployment ?? 'standard';
  if (snapshot.deployment !== 'standard' && deployment !== snapshot.deployment) {
    child.stdin.end();
    await exited;
    throw new Error(
      `Requested ${snapshot.deployment}, but the existing Driver owner is ${deployment}; use a separate data directory`,
    );
  }
  // A proxy attaches to an existing owner's policy; do not claim synchronization.
  const policySynced = ownsDriver(options.dataDir, child.pid);
  snapshot.cleanup();
  return serveInspectorHttp(
    options,
    client,
    {
      policySynced,
      deployment,
      policySecrets: snapshot.secrets,
      close: async () => {
        child.stdin.end();
        await exited;
      },
    },
    roots,
  );
}

/**
 * HTTP Inspector over an already initialized RPC transport. The
 * transport owns execution authority; this layer only renders policy evidence.
 * Normal startWebServer always starts the real Runtime subprocess above.
 */
export async function serveInspectorHttp(
  options: WebOptions,
  client: RpcClient,
  connection: {
    readonly policySynced: boolean;
    readonly deployment?: 'standard' | 'trusted-only' | 'unisolated';
    readonly policySecrets: readonly string[];
    close(): Promise<void>;
  },
  roots = hostRoots(options),
) {
  const { policySynced } = connection;
  const sessionToken = randomBytes(32).toString('hex');
  const secrets = [...connection.policySecrets, sessionToken].sort(
    (left, right) => right.length - left.length,
  );
  const driver = new WebDriver(client);
  const server = createServer((request, response) => {
    const port = (server.address() as AddressInfo).port;
    response.setHeader('X-ADF-Policy-Synced', String(policySynced));
    response.setHeader('X-ADF-Deployment', connection.deployment ?? 'standard');
    void route(request, response, {
      driver,
      hosts: [`127.0.0.1:${port}`, `localhost:${port}`],
      token: sessionToken,
      roots,
      secrets,
    }).catch(() => {
      if (!response.headersSent) {
        send(response, 400, 'Request failed');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  }).catch(async error => {
    await connection.close();
    throw error;
  });
  const port = (server.address() as AddressInfo).port;
  process.stderr.write(`${webSessionUrl(port, sessionToken)}\n`);
  return {
    port,
    sessionToken,
    server,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve())),
      );
      await connection.close();
    },
  };
}
