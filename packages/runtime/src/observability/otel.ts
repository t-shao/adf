// The Node OTLP exporter merges env credentials even when given an explicit URL.
const ambientCollectorOptions = ['HEADERS', 'CERTIFICATE', 'CLIENT_CERTIFICATE', 'CLIENT_KEY'];

/** CLI opt-in. Embedders may configure their own OpenTelemetry provider instead. */
export async function withWorkflowOtel<Result>(operation: () => Promise<Result>): Promise<Result> {
  const endpoint = process.env.ADF_OTEL_ENDPOINT;
  if (!endpoint) return operation();
  const hasAmbientCollectorCredentials = ambientCollectorOptions.some(option =>
    Boolean(
      process.env[`OTEL_EXPORTER_OTLP_${option}`]?.trim() ||
        process.env[`OTEL_EXPORTER_OTLP_TRACES_${option}`]?.trim(),
    ),
  );
  if (hasAmbientCollectorCredentials) {
    process.stderr.write(
      'ADF tracing disabled: conflicting ambient OTLP credentials or TLS settings.\n',
    );
    return operation();
  }

  const provider = await configure(endpoint).catch(() => {
    process.stderr.write('ADF tracing disabled: invalid OTLP configuration.\n');
    return undefined;
  });
  try {
    return await operation();
  } finally {
    await provider?.shutdown().catch(() => {
      process.stderr.write('ADF tracing: some spans could not be exported.\n');
    });
  }
}

async function configure(endpoint: string) {
  const url = new URL(endpoint);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid OTLP traces endpoint');

  const [
    { OTLPTraceExporter },
    { BatchSpanProcessor, NodeTracerProvider },
    { resourceFromAttributes },
  ] = await Promise.all([
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/sdk-trace-node'),
    import('@opentelemetry/resources'),
  ]);
  const exporter = new OTLPTraceExporter({ url: url.href, timeoutMillis: 750 });
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'adf' }),
    spanProcessors: [new BatchSpanProcessor(exporter, { exportTimeoutMillis: 1000 })],
  });
  provider.register();
  return provider;
}
