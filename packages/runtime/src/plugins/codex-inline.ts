import type { ExecutionCapabilities } from '@adf/plugin-sdk';

const maxReplyBytes = 256 * 1024;

// Bind output names to the authorized ports. The model supplies content, never a path.
export async function inlineArguments(ports: string[], capabilities: ExecutionCapabilities) {
  const schema = {
    type: 'object',
    properties: Object.fromEntries(ports.map(port => [port, { type: 'string' }])),
    required: ports,
    additionalProperties: false,
  };
  const blob = await capabilities.putBlobBytes(Buffer.from(JSON.stringify(schema)));
  const path = await capabilities.materializeBlobToWorkspace(
    blob.digest,
    'codex-outputs.schema.json',
    { readOnly: true },
  );
  return [
    '--disable',
    'shell_tool',
    '--disable',
    'plugins',
    '--disable',
    'apps',
    '--disable',
    'multi_agent',
    '-c',
    'web_search="disabled"',
    '--output-schema',
    path,
  ];
}

export async function inlineOutputs(
  ports: string[],
  path: string,
  capabilities: Pick<ExecutionCapabilities, 'putBlobFromWorkspace' | 'readBlobUtf8'>,
) {
  const reply = await capabilities.putBlobFromWorkspace(path);
  const contents = await capabilities.readBlobUtf8(reply.digest, maxReplyBytes);
  let fields: unknown;
  try {
    fields = JSON.parse(contents);
  } catch {
    // V8 syntax errors can contain generated code. Never echo it to the receipt.
    throw new Error('Invalid Codex output JSON');
  }
  if (
    !fields ||
    typeof fields !== 'object' ||
    Array.isArray(fields) ||
    Object.keys(fields).length !== ports.length
  ) {
    throw new Error('Invalid Codex output object');
  }
  const outputs = new Map<string, Uint8Array>();
  for (const port of ports) {
    const value: unknown = Object.hasOwn(fields, port)
      ? (fields as Record<string, unknown>)[port]
      : undefined;
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      Buffer.from(value).toString() !== value ||
      value.includes('\0')
    )
      throw new Error('Invalid Codex output field');
    outputs.set(port, Buffer.from(value));
  }
  return outputs;
}
