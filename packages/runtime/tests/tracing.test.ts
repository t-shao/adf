import { once } from 'node:events';
import { createServer } from 'node:http';
import { GraphInterrupt } from '@langchain/langgraph';
import { expect, it, vi } from 'vitest';
import { withWorkflowOtel } from '../src/observability/otel.js';
import { traceOperation } from '../src/observability/tracing.js';

it('exports only opted-in, linked spans and never serializes exception contents', async () => {
  const batches: string[] = [];
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    batches.push(Buffer.concat(chunks).toString('utf8'));
    response.end('{}');
  });
  receiver.listen(0, '127.0.0.1');
  try {
    await once(receiver, 'listening');
    const address = receiver.address();
    if (!address || typeof address === 'string') throw new Error('No OTLP test receiver');
    const endpoint = `http://127.0.0.1:${address.port}/v1/traces`;
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', endpoint);
    vi.stubEnv('OTEL_TRACES_SAMPLER', 'always_on');
    vi.stubEnv('ADF_OTEL_ENDPOINT', undefined);
    const value = { durable: true };
    const operation = () =>
      traceOperation('workflow', 'run', async () => {
        await traceOperation('node', 'generate', async () => {
          await expect(
            traceOperation('executor', 'shell-exec', async () => {
              throw new Error('private diagnostic text');
            }),
          ).rejects.toThrow('private diagnostic text');
        });
        expect(() =>
          traceOperation('node', 'review', () => {
            throw new GraphInterrupt([]);
          }),
        ).toThrow(GraphInterrupt);
        return traceOperation('eval_gate', 'compiler-prompt-pair', () => value);
      });
    expect(await withWorkflowOtel(operation)).toBe(value);
    expect(batches).toEqual([]);

    vi.stubEnv('ADF_OTEL_ENDPOINT', endpoint);
    expect(await withWorkflowOtel(operation)).toBe(value);
    const encoded = batches.join('');
    expect(encoded).not.toContain('private diagnostic text');
    const spans = batches.flatMap(batch =>
      (JSON.parse(batch) as OtlpBatch).resourceSpans.flatMap(resource =>
        resource.scopeSpans.flatMap(scope => scope.spans),
      ),
    );
    expect(spans).toHaveLength(5);
    const root = spans.find(span => span.name === 'adf.workflow');
    const executor = spans.find(span => span.name === 'adf.executor');
    const node = spans.find(span => span.spanId === executor?.parentSpanId);
    expect(node?.name).toBe('adf.node');
    expect(node?.parentSpanId).toBe(root?.spanId);
    expect(executor?.status?.code).toBe(2);
    expect(spans.every(span => span.traceId === root?.traceId)).toBe(true);
    expect(encoded).toContain('waiting_approval');
    const review = spans.find(span =>
      span.attributes?.some(attribute => attribute.value.stringValue === 'review'),
    );
    expect(review?.status?.code).not.toBe(2);
  } finally {
    vi.unstubAllEnvs();
    receiver.close();
  }
});

interface OtlpBatch {
  resourceSpans: {
    scopeSpans: {
      spans: {
        name: string;
        traceId: string;
        spanId: string;
        parentSpanId: string;
        status?: { code: number };
        attributes?: { value: { stringValue?: string } }[];
      }[];
    }[];
  }[];
}
