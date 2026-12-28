import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { computeCanonicalDigest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { TemplateAssets } from '../src/templates/assets.js';
import { sampleConfig } from './sample-workflows.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../../examples/bug-triage/host.mjs', import.meta.url));
const sourceName = 'identifier-not-for-telemetry';
const privateInput = 'local input not for telemetry';

interface Span {
  name: string;
  traceId: string;
  attributes: { key: string; value: { stringValue: string } }[];
  status?: { code: number };
}

function attribute(span: Span, name: string): string | undefined {
  return span.attributes.find(item => item.key === name)?.value.stringValue;
}

it('correlates CLI restarts without exporting inputs or changing receipts', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'adf-otel-cli-'));
  const spans: Span[] = [];
  let exportedBody = '';
  const unexpected: string[] = [];
  const receiver = createServer(async (request, response) => {
    if (request.url !== '/v1/traces') {
      unexpected.push(request.url ?? 'unknown');
      request.resume();
      response.end('{}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    exportedBody += body;
    for (const resource of JSON.parse(body).resourceSpans)
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    response.end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  try {
    await once(receiver, 'listening');
    const address = receiver.address();
    if (!address || typeof address === 'string') throw new Error('No local trace receiver');
    const endpoint = `http://127.0.0.1:${address.port}/v1/traces`;
    const executable = hostPython();
    const copy =
      'from pathlib import Path; import sys; Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())';
    const command = (script: string, ...args: string[]) => ({
      executable,
      args: ['-I', '-c', script, ...args],
    });
    const template = {
      template: 'bug-triage',
      input: { text: privateInput },
      budget: { maxIterations: 2 },
      reproduce: command(copy, '{{input.source}}', '{{output.reproduction}}'),
      diagnose: {
        runner: 'shell-exec',
        command: command(copy, '{{input.reproduction}}', '{{output.diagnosis}}'),
      },
      fix: {
        runner: 'shell-exec',
        command: command(
          'from pathlib import Path; Path("candidate").write_text("good" if Path("previous").exists() else "bad")',
        ),
      },
      verify: command(
        'from pathlib import Path; import sys; sys.exit(Path("candidate").read_text()!="good")',
      ),
    };
    const failureTemplate = {
      ...template,
      reproduce: command('import sys; sys.exit(13)'),
    };
    const config = join(workspace, 'config.yaml');
    const failureConfig = join(workspace, 'fail.yaml');
    const policy = join(workspace, 'policy.json');
    writeFileSync(config, JSON.stringify(sampleConfig(template)));
    writeFileSync(failureConfig, JSON.stringify(sampleConfig(failureTemplate)));
    writeFileSync(
      policy,
      JSON.stringify({
        trustedExecution: [template, failureTemplate]
          .flatMap(template =>
            Object.values(bugTriageExecutionNodes(template, new TemplateAssets({}))),
          )
          .map(node => ({ runner: node.runner, nodeDigest: computeCanonicalDigest(node) })),
      }),
    );
    const invoke = (dir: string, on: boolean, action: string, ...args: string[]) =>
      execute(process.execPath, [cli, action, '--data-dir', dir, '--policy', policy, ...args], {
        env: {
          ...process.env,
          LANGSMITH_ENDPOINT: `http://127.0.0.1:${address.port}/ambient`,
          LANGCHAIN_ENDPOINT: `http://127.0.0.1:${address.port}/ambient`,
          LANGSMITH_TRACING: 'true',
          LANGSMITH_TRACING_V2: 'true',
          LANGCHAIN_TRACING: 'true',
          LANGCHAIN_TRACING_V2: 'true',
          LANGCHAIN_VERBOSE: 'true',
          LANGSMITH_API_KEY: 'synthetic-noncredential',
          LANGCHAIN_API_KEY: 'synthetic-noncredential',
          ADF_OTEL_ENDPOINT: on ? endpoint : '',
          OTEL_TRACES_SAMPLER: 'always_on',
        },
        timeout: 15_000,
      });
    const run = async (dir: string, on: boolean, decision: 'approve' | 'reject') => {
      const start = await invoke(dir, on, 'run', '--config', config, '--run-id', sourceName);
      const pending = JSON.parse(start.stdout);
      expect(pending.status).toBe('waiting_approval');
      const final = await invoke(
        dir,
        on,
        'decide',
        '--approval',
        pending.approval.id,
        '--outcome',
        decision,
      );
      const resumed = await invoke(dir, on, 'resume');
      expect(JSON.parse(resumed.stdout)).toEqual(JSON.parse(final.stdout));
      return JSON.parse(final.stdout);
    };

    const offDir = join(workspace, 'off');
    const off = await run(offDir, false, 'approve');
    expect(spans).toEqual([]);
    expect(existsSync(join(offDir, 'trace-id'))).toBe(false);

    const onDir = join(workspace, 'on');
    const on = await run(onDir, true, 'approve');
    expect(on).toEqual(off);
    expect(on.status).toBe('verified');
    expect(on.executions.entries).toHaveLength(6);
    const id = readFileSync(join(onDir, 'trace-id'), 'utf8');
    const roots = spans.filter(span => span.name === 'adf.workflow');
    expect(roots.map(span => attribute(span, 'adf.stage'))).toEqual(['run', 'decide', 'resume']);
    expect(roots.every(span => attribute(span, 'adf.run.correlation_id') === id)).toBe(true);
    expect(new Set(roots.map(span => span.traceId)).size).toBe(3);
    expect(spans).toContainEqual(
      expect.objectContaining({
        attributes: expect.arrayContaining([
          { key: 'adf.outcome', value: { stringValue: 'validation_rejected' } },
        ]),
      }),
    );
    const wait = spans.find(span => attribute(span, 'adf.outcome') === 'waiting_approval');
    expect(wait?.name).toBe('adf.node');
    expect(wait?.status?.code).not.toBe(2);

    const rejectDir = join(workspace, 'reject');
    const rejected = await run(rejectDir, true, 'reject');
    expect(rejected.status).toBe('rejected');
    expect(readFileSync(join(rejectDir, 'trace-id'), 'utf8')).not.toBe(id);
    const refusal = spans.find(span => attribute(span, 'adf.outcome') === 'approval_rejected');
    expect(refusal?.name).toBe('adf.node');
    expect(refusal?.status?.code).not.toBe(2);

    await expect(
      invoke(join(workspace, 'fail'), true, 'run', '--config', failureConfig),
    ).rejects.toThrow();
    const failure = spans.find(span => attribute(span, 'adf.failure.kind') === 'execution_failed');
    expect(failure?.name).toBe('adf.executor');
    expect(failure?.status?.code).toBe(2);
    expect(unexpected).toStrictEqual([]);
    expect(exportedBody).not.toContain(privateInput);
    expect(exportedBody).not.toContain(sourceName);
    expect(exportedBody).not.toContain(copy);
    expect(exportedBody).not.toContain(workspace);
  } finally {
    receiver.close();
    rmSync(workspace, { recursive: true, force: true });
  }
}, 40_000);

it('does not forward ambient collector credentials to the ADF endpoint', async () => {
  const requests: (string | undefined)[] = [];
  const receiver = createServer((request, response) => {
    requests.push(request.headers.authorization);
    request.resume();
    response.end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  try {
    await once(receiver, 'listening');
    const address = receiver.address();
    if (!address || typeof address === 'string') throw new Error('No local trace receiver');
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('OTEL_EXPORTER_OTLP_')),
    );
    const program = `
      import { traceOperation, withWorkflowOtel } from ${JSON.stringify(new URL('../../runtime/dist/host/index.js', import.meta.url).href)};
      const value = await withWorkflowOtel(async () => traceOperation('workflow', 'test-probe', () => 'unchanged'));
      console.log(value);
    `;
    const run = (specific: Record<string, string> = {}) =>
      execute(process.execPath, ['--input-type=module', '-e', program], {
        env: {
          ...env,
          ADF_OTEL_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`,
          OTEL_TRACES_SAMPLER: 'always_on',
          ...specific,
        },
      });
    expect((await run()).stdout.trim()).toBe('unchanged');
    expect(requests).toEqual([undefined]);
    for (const prefix of ['OTEL_EXPORTER_OTLP_', 'OTEL_EXPORTER_OTLP_TRACES_']) {
      for (const setting of ['HEADERS', 'CERTIFICATE', 'CLIENT_CERTIFICATE', 'CLIENT_KEY']) {
        const result = await run({ [prefix + setting]: 'authorization=do-not-copy' });
        expect(result.stdout.trim()).toBe('unchanged');
        expect(result.stderr).toContain('conflicting ambient OTLP');
        expect(result.stderr).not.toContain('do-not-copy');
      }
    }
    expect(requests).toEqual([undefined]);
  } finally {
    receiver.close();
  }
}, 30_000);
