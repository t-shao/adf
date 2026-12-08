import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { RpcResponse } from '@adf/protocol';

const methodNames: Readonly<Record<string, string>> = {
  run: 'run',
  compare: 'compare',
  inspect: 'inspect',
  events: 'events',
  preview: 'preview',
  fork: 'fork',
  submit: 'submit',
  retry: 'retry_step',
  gate: 'decide_gate',
  'abort-iteration': 'abort_iteration',
  cancel: 'cancel',
  'recheck-recovery': 'recheck_recovery',
};

export function parseCli(args: readonly string[]) {
  const parsed = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      repo: { type: 'string', multiple: true },
      'allow-read-root': { type: 'string', multiple: true },
      'codex-executable': { type: 'string', multiple: true },
      json: { type: 'boolean' },
      port: { type: 'string' },
      params: { type: 'string' },
      'run-id': { type: 'string' },
      'new-run-id': { type: 'string' },
      'source-run-id': { type: 'string' },
      'checkpoint-id': { type: 'string' },
      'run-mode': { type: 'string' },
      bundle: { type: 'string' },
      'draft-bundle': { type: 'string' },
      parameters: { type: 'string' },
      repositories: { type: 'string' },
      'entry-artifacts': { type: 'string' },
      'actor-id': { type: 'string' },
      'idempotency-key': { type: 'string' },
      'attempt-id': { type: 'string' },
      'failed-attempt-id': { type: 'string' },
      'target-activation-id': { type: 'string' },
      'expected-envelope-digest': { type: 'string' },
      'decision-id': { type: 'string' },
      'gate-instance-id': { type: 'string' },
      'binding-digest': { type: 'string' },
      outcome: { type: 'string' },
      reason: { type: 'string' },
      'expected-iteration-frame-id': { type: 'string' },
      'after-event-seq': { type: 'string' },
      limit: { type: 'string' },
      'max-bytes': { type: 'string' },
      mode: { type: 'string' },
      'target-node-id': { type: 'string' },
      'proposal-id': { type: 'string' },
      'baseline-run-id': { type: 'string' },
      'proposed-run-id': { type: 'string' },
      'eval-gate-spec': { type: 'string' },
      'experiment-spec-digest': { type: 'string' },
      'feedback-ref': { type: 'string' },
      'simulate-submit': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const [command, positional] = parsed.positionals;
  const values = parsed.values;
  const driverArgs = ['--data-dir', values['data-dir'] ?? join(homedir(), '.adf')];
  for (const repo of values.repo ?? []) {
    driverArgs.push('--repo', repo);
  }
  for (const root of values['allow-read-root'] ?? []) {
    driverArgs.push('--allow-read-root', root);
  }
  for (const executable of values['codex-executable'] ?? []) {
    driverArgs.push('--codex-executable', executable);
  }
  const params =
    ['serve-stdio', 'web'].includes(command ?? '') || values.help
      ? {}
      : parametersFor(command, positional, values);
  return {
    command,
    method: command ? methodNames[command] : undefined,
    params,
    driverArgs,
    webOptions: {
      dataDir: driverArgs[1]!,
      port: Number(values.port ?? 0),
      repositories: Object.fromEntries(
        (values.repo ?? []).map(pair => {
          const separator = pair.indexOf('=');
          if (separator < 1) throw new Error('Invalid repo');
          return [pair.slice(0, separator), pair.slice(separator + 1)];
        }),
      ),
      allowReadRoots: values['allow-read-root'] ?? [],
      trustedCodexExecutables: values['codex-executable'] ?? [],
    },
    json: values.json ?? false,
    help: values.help ?? false,
  };
}

function parseJson(value: string): unknown {
  const text = value.trim();
  return JSON.parse(
    text.startsWith('{') || text.startsWith('[')
      ? text
      : readFileSync(text.startsWith('@') ? text.slice(1) : value, 'utf8'),
  );
}

function parametersFor(
  command: string | undefined,
  positional: string | undefined,
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const base =
    values.params ??
    (positional?.startsWith('{') || positional?.endsWith('.json') ? positional : undefined);
  if (typeof base === 'string') {
    const parsed = parseJson(base);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON parameter object');
    }
    Object.assign(params, parsed);
  } else if (positional) {
    params.runId = positional;
  }
  for (const [flag, value] of Object.entries(values)) {
    if (
      value === undefined ||
      [
        'data-dir',
        'repo',
        'allow-read-root',
        'codex-executable',
        'json',
        'params',
        'help',
      ].includes(flag)
    ) {
      continue;
    }
    const key = flag.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    if (
      [
        'bundle',
        'draft-bundle',
        'parameters',
        'repositories',
        'entry-artifacts',
        'feedback-ref',
        'eval-gate-spec',
      ].includes(flag)
    ) {
      params[key] = parseJson(String(value));
    } else if (['after-event-seq', 'limit', 'max-bytes'].includes(flag)) {
      params[key] = Number(value);
    } else {
      params[key] = value;
    }
  }
  if (command === 'events') {
    params.afterEventSeq ??= 0;
  }
  if (command === 'run') {
    params.runMode ??= 'production';
    params.parameters ??= {};
    params.entryArtifacts ??= {};
  }
  if (command && !['inspect', 'events', 'preview', 'compare'].includes(command)) {
    params.idempotencyKey ??= randomUUID();
    if (!['run', 'fork'].includes(command)) {
      params.actorId ??= 'cli';
    }
  }
  return params;
}

export function driverEntry(): string {
  return fileURLToPath(new URL('./stdio-entry.js', import.meta.resolve('@adf/runtime')));
}

function exitOf(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}

export class RpcClient {
  private readonly lines: AsyncIterator<string>;
  private sequence = 0;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stderr.pipe(process.stderr);
  }

  async call(method: string, params: Readonly<Record<string, unknown>>): Promise<RpcResponse> {
    const id = ++this.sequence;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const line = await this.lines.next();
    if (line.done) {
      throw new Error('Driver closed unexpectedly');
    }
    const response = JSON.parse(line.value) as RpcResponse;
    if (response.id !== id) {
      throw new Error('Unexpected JSON-RPC response ID');
    }
    return response;
  }
  private async resolveSpill(value: unknown): Promise<unknown> {
    if (
      !value ||
      typeof value !== 'object' ||
      !('oversized' in value) ||
      value.oversized !== true ||
      !('blobDigest' in value) ||
      typeof value.blobDigest !== 'string' ||
      !('byteLength' in value)
    ) {
      return value;
    }
    const response = await this.call('blob.get', { digest: value.blobDigest });
    if ('error' in response) {
      throw new Error(response.error.message);
    }
    const result = response.result as { stagedPath: string; digest: string; byteLength: number };
    const bytes = readFileSync(result.stagedPath);
    try {
      if (
        bytes.length !== value.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== value.blobDigest
      ) {
        throw new Error('CAS spill digest mismatch');
      }
      return JSON.parse(bytes.toString('utf8'));
    } finally {
      unlinkSync(result.stagedPath);
    }
  }

  async resolveResult(value: unknown): Promise<unknown> {
    const result = await this.resolveSpill(value);
    if (
      result &&
      typeof result === 'object' &&
      'events' in result &&
      Array.isArray(result.events)
    ) {
      const events = [];
      for (const event of result.events) {
        events.push(await this.resolveSpill(event));
      }
      return { ...result, events };
    }
    return result;
  }
}

export async function executeCli(args: readonly string[]): Promise<number> {
  const options = parseCli(args);
  if (options.help || !options.command) {
    process.stdout.write(
      'adf <run|inspect|events|preview|compare|fork|submit|retry|gate|abort-iteration|cancel|recheck-recovery|web|serve-stdio> [--data-dir DIR] [--codex-executable PATH] [--params JSON_FILE] [--json]\n',
    );
    return options.help ? 0 : 1;
  }
  if (options.command === 'web') {
    const { startWebServer } = await import('./web/server.js');
    const web = await startWebServer(options.webOptions);
    await new Promise<void>(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    await web.close();
    return 0;
  }
  if (options.command === 'serve-stdio') {
    return exitOf(
      spawn(process.execPath, [driverEntry(), ...options.driverArgs], { stdio: 'inherit' }),
    );
  }
  if (!options.method) {
    throw new Error('Unknown command');
  }
  const child = spawn(process.execPath, [driverEntry(), ...options.driverArgs]);
  const exited = exitOf(child);
  const client = new RpcClient(child);
  try {
    const init = await client.call('initialize', {
      protocolVersion: 'adf.rpc/v1',
      irVersions: ['wf.ir/v1'],
      clientInfo: { name: 'adf-cli', version: '0.1.0', language: 'typescript' },
    });
    const response = 'error' in init ? init : await client.call(options.method, options.params);
    if ('error' in response) {
      process.stderr.write(`${JSON.stringify(response.error)}\n`);
      return 1;
    }
    process.stdout.write(
      `${JSON.stringify(await client.resolveResult(response.result), null, options.json ? 0 : 2)}\n`,
    );
    return 0;
  } finally {
    child.stdin.end();
    await exited;
  }
}

export { startWebServer } from './web/server.js';
