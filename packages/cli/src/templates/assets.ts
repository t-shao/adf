import { createHash } from 'node:crypto';
import type { ArtifactRef, AssetRef, ExecStepNode } from '@adf/kernel';
import type { ReleaseSelector } from '@adf/runtime/host';
import { object, string } from './validation.js';

export interface TemplateBlob {
  readonly digest: string;
  readonly bytes: Uint8Array;
  readonly localPath?: string;
}

export interface LocalTemplateFile {
  readonly field: string;
  readonly path: string;
  readonly digest: string;
}

export interface TemplateOptions {
  /** Only the host resolves owner-configured files. */
  readonly readFile?: (path: string) => Uint8Array;
  readonly registerRelease?: (role: string, selector: ReleaseSelector) => void;
}

export function templateInput(value: unknown, path: string) {
  const input = object(value, path, ['text', 'path']);
  if (Object.keys(input).length !== 1)
    throw new Error(`${path}: specify exactly one of text or path`);
  if (Object.hasOwn(input, 'text')) {
    if (typeof input.text !== 'string') throw new Error(`${path}.text: expected a string`);
    return { text: input.text };
  }
  return { path: string(input.path, `${path}.path`) };
}

export class TemplateAssets {
  readonly blobs = new Map<string, TemplateBlob>();
  readonly localFiles: LocalTemplateFile[] = [];

  constructor(private readonly options: TemplateOptions) {}

  add(bytes: Uint8Array, localPath?: string): string {
    const digest = createHash('sha256').update(bytes).digest('hex');
    const existing = this.blobs.get(digest);
    if (!existing || (existing.localPath === undefined && localPath !== undefined)) {
      this.blobs.set(digest, {
        digest,
        bytes: Buffer.from(bytes),
        ...(localPath === undefined ? {} : { localPath }),
      });
    }
    return digest;
  }

  text(text: string): string {
    return this.add(Buffer.from(text, 'utf8'));
  }

  pin(role: string, node: ExecStepNode, id: unknown): ExecStepNode {
    if (id === undefined) return node;
    const pinned = typeof id === 'string' ? id : object(id, 'release', ['version']).version;
    if (
      !this.options.registerRelease ||
      typeof pinned !== 'string' ||
      (id !== 'stable' && !/^[a-f0-9]{64}$/.test(pinned))
    )
      throw new Error('Expected an owner-resolved RSI release');
    this.options.registerRelease(role, typeof id === 'string' ? id : { version: pinned });
    return node;
  }

  input(value: unknown, path: string): string {
    const input = templateInput(value, path);
    if (input.text !== undefined) return this.text(input.text);
    const localPath = input.path;
    if (!this.options.readFile) {
      throw new Error(`${path}: local file requires a file resolver (${localPath})`);
    }
    try {
      const digest = this.add(this.options.readFile(localPath), localPath);
      this.localFiles.push({ field: path, path: localPath, digest });
      return digest;
    } catch (error) {
      throw new Error(`${path}: cannot read ${localPath}: ${String(error)}`);
    }
  }

  asset(id: string, kind: 'prompt' | 'memory', text: string): AssetRef {
    return { id, kind, version: 1, digest: this.text(text) };
  }

  entry(value: unknown): ArtifactRef {
    return {
      id: 'entry-source',
      version: 1,
      digest: this.input(value, 'input'),
      kind: 'file',
      producerAttemptId: null,
      parents: [],
    };
  }
}
