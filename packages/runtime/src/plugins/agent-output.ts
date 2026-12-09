import type { ExecutionCapabilities, PublishedBlob } from '@adf/plugin-sdk';

export async function validateAgentBlob(
  kind: 'file' | 'text' | 'json',
  blob: PublishedBlob,
  capabilities: ExecutionCapabilities,
): Promise<void> {
  if (kind !== 'file') {
    const text = await capabilities.readBlobUtf8(blob.digest);
    if (kind === 'json') {
      JSON.parse(text);
    }
  }
}
