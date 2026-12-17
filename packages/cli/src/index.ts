import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { KernelEvent } from '@adf/kernel';
import type {
  EventsResult,
  InitializeResult,
  InspectRunResult,
  MutationResult,
  RpcResponse,
} from '@adf/protocol';
import { deploymentOf, loadHostPolicy, unisolatedNotice } from '@adf/runtime';
import { openBrowser, webSessionUrl } from './browser.js';
import { formatCliSummary } from './summary.js';
import { loadTemplate, uploadTemplateBlobs } from './template-run.js';
import { renderTemplateYaml } from './templates/index.js';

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

function templateRunId(idempotencyKey: string | undefined): string {
  if (idempotencyKey === undefined) return randomUUID();
  // Retries must address the same run even if the template payload has changed.
  const digest = createHash('sha256')
    .update(JSON.stringify(['cli-template-run', idempotencyKey]))
    .digest('hex');
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    digest.slice(12, 16),
    digest.slice(16, 20),
    digest.slice(20, 32),
  ].join('-');
}

export function parseCli(args: readonly string[]) {
  const parsed = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      repo: { type: 'string', multiple: true },
      'allow-read-root': { type: 'string', multiple: true },
      'codex-executable': { type: 'string', multiple: true },
      'agy-executable': { type: 'string', multiple: true },
      policy: { type: 'string' },
      'policy-file': { type: 'string' },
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
      config: { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean' },
      wait: { type: 'boolean' },
      open: { type: 'boolean' },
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
  for (const executable of values['agy-executable'] ?? []) {
    driverArgs.push('--agy-executable', executable);
  }
  if (values.policy !== undefined && values['policy-file'] !== undefined) {
    throw new Error('Specify only one of --policy and --policy-file');
  }
  const policyPath = values.policy ?? values['policy-file'];
  if (policyPath !== undefined) {
    driverArgs.push('--policy', policyPath);
  }
  const configPath =
    command === 'run'
      ? (values.config ??
        (values.bundle === undefined &&
        values.params === undefined &&
        /\.ya?ml$/i.test(positional ?? '')
          ? positional
          : undefined))
      : undefined;
  if (
    configPath &&
    (values.bundle !== undefined ||
      values.params !== undefined ||
      values['entry-artifacts'] !== undefined)
  ) {
    throw new Error(
      'Template config cannot be combined with --bundle, --params or --entry-artifacts',
    );
  }
  const params =
    ['serve-stdio', 'web', 'init'].includes(command ?? '') || values.help
      ? {}
      : parametersFor(command, configPath ? undefined : positional, values);
  if (configPath) {
    params.runId ??= templateRunId(values['idempotency-key']);
    delete params.runMode;
    if (values['run-mode'] !== undefined) params.runMode = values['run-mode'];
    if (values.parameters === undefined) delete params.parameters;
  }
  return {
    command,
    positional,
    configPath,
    out: values.out ?? 'adf.yaml',
    force: values.force ?? false,
    open: values.open ?? false,
    wait: values.wait ?? false,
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
      trustedAgyExecutables: values['agy-executable'] ?? [],
      ...(policyPath === undefined ? {} : { policyPath }),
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
        'agy-executable',
        'policy',
        'policy-file',
        'json',
        'params',
        'help',
        'config',
        'out',
        'force',
        'wait',
        'open',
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
    params.runMode = values['run-mode'] ?? 'debug';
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

  constructor(
    private readonly child: Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr'>,
  ) {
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

/** Named, repository-owned native entry. No dynamic import of user-supplied code. */
async function runNativeTicketImport(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'data-dir': { type: 'string' },
      resume: { type: 'boolean' },
      'parallel-validation': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'adf run ticket-import --data-dir DIR [--resume] [--parallel-validation]\n',
    );
    return 0;
  }
  if (!values['data-dir'])
    throw new Error('Use --data-dir to select a dedicated native run directory');
  const directory = fileURLToPath(
    new URL('../../../benchmarks/workflow-ticket-import/langgraph/', import.meta.url),
  );
  if (!existsSync(join(directory, 'node_modules', '@langchain', 'langgraph'))) {
    throw new Error(
      'Native ticket example dependencies are not installed; run npm ci in benchmarks/workflow-ticket-import/langgraph',
    );
  }
  const scriptArgs = [
    join(directory, 'run.mjs'),
    values.resume ? 'resume' : 'run',
    resolve(values['data-dir']),
    ...(values['parallel-validation'] ? ['--parallel-validation'] : []),
  ];
  const child = spawn(process.execPath, scriptArgs, {
    stdio: 'inherit',
    env: { ...process.env, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
  });
  return exitOf(child);
}

export async function executeCli(args: readonly string[]): Promise<number> {
  if (args[0] === 'native') {
    process.env.LANGSMITH_TRACING = 'false';
    process.env.LANGCHAIN_TRACING_V2 = 'false';
    if (args[1] === 'serve-stdio') {
      const { executeNativeStdio } = await import('./native-stdio.js');
      return executeNativeStdio(args.slice(2));
    }
    if (args[1] === 'web') {
      const { executeNativeWeb } = await import('./web/native.js');
      return executeNativeWeb(args.slice(2));
    }
    const { executeNativeCli } = await import('./native-workflow.js');
    return executeNativeCli(args.slice(1));
  }
  if (args[0] === 'run' && args[1] === 'ticket-import') {
    return runNativeTicketImport(args.slice(2));
  }
  const options = parseCli(args);
  if (options.help || !options.command) {
    process.stdout.write(
      'adf native --help\nadf run ticket-import --data-dir DIR [--resume] [--parallel-validation]\nadf <init|run|inspect|events|preview|compare|fork|submit|retry|gate|abort-iteration|cancel|recheck-recovery|web|serve-stdio> [--data-dir DIR] [--codex-executable PATH] [--agy-executable PATH] [--policy PATH] [--params JSON_FILE] [--json]\n',
    );
    return options.help ? 0 : 1;
  }
  if (options.command === 'init') return initializeTemplate(options);
  if (options.command === 'web') return serveWeb(options);
  if (options.command === 'serve-stdio') {
    return exitOf(
      spawn(process.execPath, [driverEntry(), ...options.driverArgs], { stdio: 'inherit' }),
    );
  }
  if (!options.method) throw new Error('Unknown command');
  return executeRpcCommand(options, options.command, options.method);
}

type CliOptions = ReturnType<typeof parseCli>;

function initializeTemplate(options: CliOptions): number {
  if (!options.positional) throw new Error('Expected a template: compiler-opt or bug-triage');
  const yaml = renderTemplateYaml(options.positional);
  try {
    writeFileSync(options.out, yaml, { flag: options.force ? 'w' : 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`${options.out} already exists; use --force to overwrite`);
    throw error;
  }
  const result = { templateId: options.positional, path: options.out };
  process.stdout.write(
    `${options.json ? JSON.stringify(result) : formatCliSummary('init', result)}\n`,
  );
  return 0;
}

async function serveWeb(options: CliOptions): Promise<number> {
  const { startWebServer } = await import('./web/server.js');
  const web = await startWebServer(options.webOptions);
  try {
    if (options.open) openBrowser(webSessionUrl(web.port, web.sessionToken));
  } catch (error) {
    await web.close();
    throw error;
  }
  await new Promise<void>(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await web.close();
  return 0;
}

async function executeRpcCommand(
  options: CliOptions,
  command: string,
  method: string,
): Promise<number> {
  const template = options.configPath ? loadTemplate(options.configPath) : undefined;
  const child = spawn(process.execPath, [driverEntry(), ...options.driverArgs]);
  const exited = exitOf(child);
  const client = new RpcClient(child);
  try {
    return await runConnectedRpcCommand(options, command, method, client, template);
  } finally {
    child.stdin.end();
    await exited;
  }
}

/** RPC command application logic; the caller owns the transport and its execution authority. */
export async function runConnectedRpcCommand(
  options: CliOptions,
  command: string,
  method: string,
  client: RpcClient,
  template = options.configPath ? loadTemplate(options.configPath) : undefined,
  output = {
    stdout: (text: string) => {
      process.stdout.write(text);
    },
    stderr: (text: string) => {
      process.stderr.write(text);
    },
  },
): Promise<number> {
  const init = await client.call('initialize', {
    protocolVersion: 'adf.rpc/v1',
    irVersions: ['wf.ir/v1'],
    clientInfo: { name: 'adf-cli', version: '0.1.0', language: 'typescript' },
  });
  const requestedPolicy =
    options.webOptions.policyPath === undefined
      ? undefined
      : loadHostPolicy(options.webOptions.policyPath);
  const requestedDeployment = requestedPolicy ? deploymentOf(requestedPolicy) : undefined;
  // A successful initialize without an explicit deployment is the standard owner.
  const ownerDeployment =
    'error' in init ? undefined : ((init.result as InitializeResult).deployment ?? 'standard');
  if (
    requestedDeployment !== undefined &&
    requestedDeployment !== 'standard' &&
    ownerDeployment !== undefined &&
    ownerDeployment !== requestedDeployment
  ) {
    output.stderr(
      `Requested ${requestedDeployment}, but the existing Driver owner is ${ownerDeployment}; use a separate data directory.\n`,
    );
    return 1;
  }
  if (ownerDeployment === 'trusted-only') {
    output.stderr(
      'ADF owner deployment: trusted-only (approved host tools; no Attempt OS isolation).\n',
    );
  }
  if (ownerDeployment === 'unisolated') {
    output.stderr(`${unisolatedNotice}\n`);
  }
  let params = options.params;
  if (template && !('error' in init)) {
    await uploadTemplateBlobs(client, template.blobs, init.result as InitializeResult);
    params = {
      bundle: template.bundle,
      parameters: template.parameters,
      runMode: template.runMode,
      ...params,
      entryArtifacts: template.entryArtifacts,
    };
  }
  const response = 'error' in init ? init : await client.call(method, params);
  if ('error' in response) {
    output.stderr(`${JSON.stringify(response.error)}\n`);
    return 1;
  }
  const result = await client.resolveResult(response.result);
  await printRpcResult(client, options, command, params, result, output.stdout);
  return 0;
}

async function printRpcResult(
  client: RpcClient,
  options: CliOptions,
  command: string,
  params: CliOptions['params'],
  result: unknown,
  write: (text: string) => void,
): Promise<void> {
  const humanCommands = [
    'run',
    'inspect',
    'fork',
    'compare',
    'gate',
    'preview',
    'abort-iteration',
    'cancel',
  ];
  if (!options.json && humanCommands.includes(command)) {
    const runId = (result as Partial<MutationResult>).runId;
    const inspection = (result as Partial<InspectRunResult>).run;
    const detailed =
      runId || (inspection && options.wait)
        ? await inspectCurrent(client, runId ?? inspection!.runId, options.wait)
        : result;
    const state = detailed as Partial<InspectRunResult>;
    const hasOpenGates = Boolean(state.openGates?.length);
    const events =
      hasOpenGates || state.trajectory?.loops.some(loop => loop.candidates.length)
        ? await summaryEvents(client, state.run!.runId, state.headEventSeq!, hasOpenGates)
        : [];
    write(`${formatCliSummary(command, detailed, options.driverArgs, { params, events })}\n`);
  } else {
    write(`${JSON.stringify(result, null, options.json ? 0 : 2)}\n`);
  }
}

export { startWebServer } from './web/server.js';

async function inspectCurrent(
  client: RpcClient,
  runId: string,
  wait: boolean,
): Promise<InspectRunResult> {
  for (let poll = 0; ; poll++) {
    const response = await client.call('inspect', { runId });
    if ('error' in response) throw new Error(response.error.message);
    const state = (await client.resolveResult(response.result)) as InspectRunResult;
    const active = state.waitingReasons.some(reason =>
      ['awaiting_compile', 'awaiting_write_lock', 'attempt_running', 'attempt_stopping'].includes(
        reason.code,
      ),
    );
    if (!wait || state.run.status !== 'running' || !active || poll >= 600) return state;
    await setTimeout(100);
  }
}

export { buildCliSummary, formatCliSummary } from './summary.js';
export * from './templates/index.js';

async function summaryEvents(
  client: RpcClient,
  runId: string,
  head: number,
  includeGates: boolean,
): Promise<KernelEvent[]> {
  const events: KernelEvent[] = [];
  let cursor = 0;
  while (cursor < head) {
    const response = await client.call('events', { runId, afterEventSeq: cursor });
    if ('error' in response) throw new Error(response.error.message);
    const page = (await client.resolveResult(response.result)) as EventsResult;
    for (const event of page.events as KernelEvent[]) {
      if (event.eventSeq > head) continue;
      if (
        event.kind === 'LoopCandidateRecorded' ||
        (includeGates &&
          [
            'RunInitialized',
            'RunInitializedLangGraphV1',
            'RunInitializedLangGraphBridgeV1',
            'RunInitializedLangGraphCallV1',
            'RunInitializedLangGraphLoopV1',
            'RunInitializedLangGraphForkV1',
            'RunInitializedLangGraphAttributedLoopV1',
            'RunInitializedLangGraphScoredForkV1',
            'ActivationEntered',
            'GateOpened',
          ].includes(event.kind))
      ) {
        events.push(event);
      }
    }
    if (!page.hasMore || page.nextCursor <= cursor) break;
    cursor = page.nextCursor;
  }
  return events;
}
