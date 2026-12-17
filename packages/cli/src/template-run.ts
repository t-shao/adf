import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { BlobPutResult, InitializeResult } from '@adf/protocol';
import type { RpcClient } from './legacy-entry.js';
import { expandTemplateConfig, type TemplateBlob } from './templates/index.js';

export function loadTemplate(path: string) {
  const configPath = resolve(path);
  return expandTemplateConfig(readFileSync(configPath, 'utf8'), {
    readFile: localPath => {
      const absolute = resolve(dirname(configPath), localPath);
      if (!statSync(absolute).isFile()) throw new Error('Expected a regular file');
      return readFileSync(absolute);
    },
  });
}

export async function uploadTemplateBlobs(
  client: RpcClient,
  blobs: readonly TemplateBlob[],
  init: InitializeResult,
) {
  for (const blob of blobs) {
    const bytes = Buffer.from(blob.bytes);
    const inline =
      bytes.length <= 1024 * 1024 && Math.ceil(bytes.length / 3) * 4 + 1024 < init.maxFrameBytes;
    const directory = inline ? undefined : mkdtempSync(join(init.dataDir, 'staging', 'cli-'));
    try {
      const sourcePath = directory === undefined ? undefined : join(directory, 'input');
      if (sourcePath) writeFileSync(sourcePath, bytes, { mode: 0o600, flag: 'wx' });
      const response = await client.call('blob.put', {
        expectedDigest: blob.digest,
        ...(sourcePath ? { sourcePath } : { contentBase64: bytes.toString('base64') }),
      });
      if ('error' in response) throw new Error(response.error.message);
      const stored = (await client.resolveResult(response.result)) as BlobPutResult;
      if (stored.digest !== blob.digest || stored.byteLength !== bytes.length)
        throw new Error('Blob upload verification failed');
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }
}
