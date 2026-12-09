import type { RpcResponse } from '@adf/protocol';

export interface StudioDriver {
  call(method: string, params: Record<string, unknown>): Promise<RpcResponse>;
  blob(digest: string, maxBytes?: number): Promise<Buffer>;
  /** Frozen host evidence for prospective permission digests, never execution authority. */
  agentIsolationEvidence(): string;
}

export class StudioFault extends Error {
  constructor(readonly detail: unknown) {
    super('Studio operation failed');
  }
}

export async function call<Result>(
  driver: StudioDriver,
  method: string,
  params: Record<string, unknown>,
): Promise<Result> {
  const response = await driver.call(method, params);
  if ('error' in response) throw new StudioFault(response.error);
  return response.result as Result;
}

export async function put(driver: StudioDriver, bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength > 1024 * 1024) throw new Error('Studio asset exceeds 1 MiB');
  const result = await call<{ digest: string }>(driver, 'blob.put', {
    contentBase64: Buffer.from(bytes).toString('base64'),
  });
  return result.digest;
}
