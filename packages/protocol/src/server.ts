import type { Readable, Writable } from 'node:stream';
import { errorResponse, RpcFault } from './errors.js';
import { encodeFrame, frameTooLarge, NdjsonDecoder } from './ndjson.js';
import {
  DEFAULT_MAX_FRAME_BYTES,
  type InitializeResult,
  MIN_FRAME_BYTES,
  PROTOCOL_VERSION,
  type RpcId,
  type RpcResponse,
} from './types.js';

export interface RpcContext {
  readonly id: RpcId;
  readonly maxFrameBytes: number;
  fits(result: unknown, budget?: number): boolean;
}
export type SpillOversizedResponse = (serializedJson: string) => Promise<{
  digest: string;
  byteLength: number;
}>;

export interface RpcMethodHandler {
  readonly spillOversizedResponse?: SpillOversizedResponse;
  /** Extensions are explicit per owner transport; disabled on the legacy driver. */
  readonly extensionMethods?: Readonly<Record<string, 'read' | 'write'>>;
  handle(
    method: string,
    params: Readonly<Record<string, unknown>>,
    context: RpcContext,
  ): Promise<unknown>;
}

const mutations = new Set([
  'initialize',
  'blob.put',
  'blob.get',
  'run',
  'fork',
  'submit',
  'retry_step',
  'decide_gate',
  'abort_iteration',
  'cancel',
  'recheck_recovery',
]);
const methods = new Set([...mutations, 'inspect', 'events', 'preview', 'compare']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(value: unknown): value is RpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

// Reserve enough wire space even for the largest safe integer byteLength.
const minimalSpill = {
  oversized: true,
  blobDigest: '0'.repeat(64),
  byteLength: Number.MAX_SAFE_INTEGER,
};

function boundedFrameError(id: RpcId, maxFrameBytes: number): RpcResponse {
  const response = errorResponse(id, frameTooLarge());
  try {
    encodeFrame(response, maxFrameBytes);
    return response;
  } catch {
    return errorResponse(null, frameTooLarge());
  }
}

export class RpcServer {
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES;
  private initialized = false;
  constructor(
    private readonly handler: RpcMethodHandler,
    private readonly spillOversizedResponse:
      | SpillOversizedResponse
      | undefined = handler.spillOversizedResponse,
  ) {}

  async dispatch(value: unknown): Promise<RpcResponse | undefined> {
    const id = isRecord(value) && validId(value.id) ? value.id : null;
    try {
      if (
        !isRecord(value) ||
        value.jsonrpc !== '2.0' ||
        typeof value.method !== 'string' ||
        (Object.hasOwn(value, 'id') && !validId(value.id))
      ) {
        throw new RpcFault('invalid_request');
      }
      const notification = !Object.hasOwn(value, 'id');
      const extension = this.handler.extensionMethods;
      const mode =
        extension && Object.hasOwn(extension, value.method) ? extension[value.method] : undefined;
      if (notification && (mutations.has(value.method) || mode === 'write')) {
        throw new RpcFault('invalid_request');
      }
      if (!methods.has(value.method) && !mode) {
        throw new RpcFault('method_not_found');
      }
      if (value.params !== undefined && !isRecord(value.params)) {
        throw new RpcFault('invalid_params');
      }
      const params = value.params ?? {};
      const method = value.method;
      if (method === 'initialize') {
        this.validateInitialize(params);
      } else if (!this.initialized) {
        throw new RpcFault('not_initialized');
      }
      if (notification) {
        return undefined;
      }
      const responseBudget =
        method === 'initialize'
          ? Math.min(Number(params.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES), this.maxFrameBytes)
          : this.maxFrameBytes;
      try {
        encodeFrame({ jsonrpc: '2.0', id, result: minimalSpill }, responseBudget);
      } catch {
        return boundedFrameError(id, responseBudget);
      }
      const context: RpcContext = {
        id,
        maxFrameBytes: this.maxFrameBytes,
        fits: (result, budget = this.maxFrameBytes) => {
          try {
            encodeFrame({ jsonrpc: '2.0', id, result }, Math.min(budget, this.maxFrameBytes));
            return true;
          } catch {
            return false;
          }
        },
      };
      const result = await this.handler.handle(method, params, context);
      if (method === 'initialize') {
        const initialized = result as InitializeResult;
        if (
          !Number.isSafeInteger(initialized.maxFrameBytes) ||
          initialized.maxFrameBytes < MIN_FRAME_BYTES ||
          initialized.maxFrameBytes >
            Math.min(
              Number(params.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES),
              DEFAULT_MAX_FRAME_BYTES,
            )
        ) {
          throw new RpcFault('internal_error', 'Invalid negotiated frame length');
        }
        encodeFrame({ jsonrpc: '2.0', id, result }, initialized.maxFrameBytes);
        this.maxFrameBytes = initialized.maxFrameBytes;
        this.initialized = true;
      }
      if (this.spillOversizedResponse && !context.fits(result)) {
        const stored = await this.spillOversizedResponse(JSON.stringify(result));
        return {
          jsonrpc: '2.0',
          id,
          result: { oversized: true, blobDigest: stored.digest, byteLength: stored.byteLength },
        };
      }
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return errorResponse(id, error instanceof RpcFault ? error : new RpcFault('internal_error'));
    }
  }

  private validateInitialize(params: Readonly<Record<string, unknown>>): void {
    if (this.initialized) {
      throw new RpcFault('invalid_request', 'already_initialized');
    }
    if (
      params.protocolVersion !== PROTOCOL_VERSION ||
      !Array.isArray(params.irVersions) ||
      !params.irVersions.includes('wf.ir/v1')
    ) {
      throw new RpcFault('incompatible_version');
    }
    if (
      params.maxFrameBytes !== undefined &&
      (!Number.isSafeInteger(params.maxFrameBytes) ||
        Number(params.maxFrameBytes) < MIN_FRAME_BYTES)
    ) {
      throw new RpcFault('invalid_params');
    }
    if (
      !isRecord(params.clientInfo) ||
      ['name', 'version', 'language'].some(
        key => typeof (params.clientInfo as Record<string, unknown>)[key] !== 'string',
      )
    ) {
      throw new RpcFault('invalid_params');
    }
  }
}

export class StdioRpcTransport {
  constructor(
    private readonly server: RpcServer,
    private readonly input: Readable,
    private readonly output: Writable,
  ) {}

  async serve(): Promise<void> {
    const decoder = new NdjsonDecoder();
    for await (const chunk of this.input) {
      for (const frame of decoder.push(chunk as Uint8Array)) {
        const response =
          'fault' in frame
            ? errorResponse(null, frame.fault)
            : await this.server.dispatch(frame.value);
        decoder.maxFrameBytes = this.server.maxFrameBytes;
        if (response) {
          await this.write(response);
        }
      }
    }
  }

  private async write(response: RpcResponse): Promise<void> {
    let encoded: Buffer;
    try {
      encoded = encodeFrame(response, this.server.maxFrameBytes);
    } catch {
      const fault = new RpcFault('invalid_request', 'frame_too_large', { code: 'frame_too_large' });
      try {
        encoded = encodeFrame(errorResponse(response.id, fault), this.server.maxFrameBytes);
      } catch {
        encoded = encodeFrame(errorResponse(null, fault), this.server.maxFrameBytes);
      }
    }
    await new Promise<void>((resolve, reject) => {
      this.output.write(encoded, error => (error ? reject(error) : resolve()));
    });
  }
}
