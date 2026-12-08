import { Buffer } from 'node:buffer';
import { RpcFault } from './errors.js';
import { DEFAULT_MAX_FRAME_BYTES } from './types.js';

export type DecodedFrame = { readonly value: unknown } | { readonly fault: RpcFault };

export function frameTooLarge(): RpcFault {
  return new RpcFault('invalid_request', 'frame_too_large', { code: 'frame_too_large' });
}

export function encodeFrame(value: unknown, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  if (bytes.length > maxFrameBytes) {
    throw frameTooLarge();
  }
  return bytes;
}

export class NdjsonDecoder {
  private buffer = Buffer.alloc(0);
  private length = 0;
  private discarding = false;
  constructor(public maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {}

  *push(chunk: Uint8Array): Generator<DecodedFrame> {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline < 0 ? bytes.length : newline;
      const segment = bytes.subarray(offset, end);
      offset = newline < 0 ? bytes.length : newline + 1;
      if (!this.discarding) {
        if (this.length + segment.length + 1 > this.maxFrameBytes) {
          this.reset();
          this.discarding = true;
          yield { fault: frameTooLarge() };
        } else {
          this.append(segment);
        }
      }
      if (newline >= 0) {
        if (!this.discarding) {
          yield this.decode();
        }
        this.reset();
        this.discarding = false;
      }
    }
  }

  private append(segment: Buffer): void {
    const required = this.length + segment.length;
    if (required > this.buffer.length) {
      const capacity = Math.min(
        this.maxFrameBytes,
        Math.max(required, this.buffer.length * 2, 1024),
      );
      const replacement = Buffer.allocUnsafe(capacity);
      this.buffer.copy(replacement, 0, 0, this.length);
      this.buffer = replacement;
    }
    segment.copy(this.buffer, this.length);
    this.length = required;
  }

  private reset(): void {
    this.length = 0;
    if (this.buffer.length > 64 * 1024) {
      this.buffer = Buffer.alloc(0);
    }
  }

  private decode(): DecodedFrame {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        this.buffer.subarray(0, this.length),
      );
      return { value: JSON.parse(text) };
    } catch {
      return { fault: new RpcFault('parse_error') };
    }
  }
}
