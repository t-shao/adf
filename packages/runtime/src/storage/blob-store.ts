import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type BlobGetParams,
  type BlobGetResult,
  type BlobPutParams,
  type BlobPutResult,
  RpcFault,
} from '@adf/protocol';
import { authorizedPath, openedPath, within } from './paths.js';

const chunkSize = 64 * 1024;
const inlineLimit = 1024 * 1024;
const digestPattern = /^[0-9a-f]{64}$/;

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function ensureDirectory(path: string): void {
  if (!existsSync(path)) {
    ensureDirectory(dirname(path));
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(path);
    syncDirectory(dirname(path));
  }
}

function prepareFanout(dataDir: string): void {
  const root = join(dataDir, 'blobs', 'sha256');
  const sentinel = join(root, '.fanout-synced');
  if (existsSync(sentinel)) {
    return;
  }
  // A prior failed fsync can leave all 256 buckets present without durable directory entries.
  for (let index = 0; index < 256; index++) {
    const directory = join(root, index.toString(16).padStart(2, '0'));
    if (!existsSync(directory)) {
      mkdirSync(directory, { mode: 0o700 });
    }
  }
  // Existence does not prove an earlier ensureDirectory parent fsync succeeded.
  const parentDir = dirname(dataDir);
  const dirsToSync = [
    root,
    join(dataDir, 'blobs'),
    join(dataDir, 'staging'),
    join(dataDir, 'tmp'),
    dataDir,
    ...(parentDir !== dataDir ? [parentDir] : []),
  ];
  for (const path of dirsToSync) {
    syncDirectory(path);
  }
  const temporary = join(root, `.fanout-${randomUUID()}.part`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, sentinel);
    try {
      syncDirectory(root);
    } catch (error) {
      unlinkSync(sentinel);
      throw error;
    }
  } finally {
    if (existsSync(temporary)) {
      unlinkSync(temporary);
    }
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkDigest(digest: unknown): asserts digest is string {
  if (typeof digest !== 'string' || !digestPattern.test(digest)) {
    throw new RpcFault('invalid_params', 'invalid_digest');
  }
}

export class BlobStore {
  readonly dataDir: string;
  readonly stagingDir: string;
  private readonly dirtyShardDirs = new Set<string>();
  private readonly persistedDirtyShardDirs = new Set<string>();
  private readonly roots: readonly string[];

  constructor(dataDir: string, allowReadRoots: readonly string[] = [], readOnly = false) {
    if (!readOnly) ensureDirectory(resolve(dataDir));
    this.dataDir = realpathSync(dataDir);
    this.stagingDir = join(this.dataDir, 'staging');
    if (readOnly) {
      this.roots = [];
      return;
    }
    chmodSync(this.dataDir, 0o700);
    for (const path of [
      this.stagingDir,
      join(this.dataDir, 'tmp'),
      join(this.dataDir, 'blobs', 'sha256'),
    ]) {
      ensureDirectory(path);
      if (realpathSync(path) !== path) {
        throw new RpcFault('path_access_denied');
      }
    }
    prepareFanout(this.dataDir);
    for (const marker of readdirSync(join(this.dataDir, 'tmp'))) {
      if (/^dirty-[0-9a-f]{2}$/.test(marker)) {
        const shardDir = join(this.dataDir, 'blobs', 'sha256', marker.slice('dirty-'.length));
        this.dirtyShardDirs.add(shardDir);
        this.persistedDirtyShardDirs.add(shardDir);
        this.syncDirtyShard(shardDir);
      }
    }
    chmodSync(this.stagingDir, 0o700);
    this.roots = [this.stagingDir, ...allowReadRoots.map(root => realpathSync(root))];
  }

  private path(digest: string): string {
    checkDigest(digest);
    return join(this.dataDir, 'blobs', 'sha256', digest.slice(0, 2), digest);
  }

  private openBlob(digest: string): number {
    const path = this.path(digest);
    if (!existsSync(path)) {
      throw new RpcFault('blob_not_found');
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (openedPath(fd) !== path || !fstatSync(fd).isFile()) {
        throw new RpcFault('path_access_denied');
      }
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  read(digest: string, maxBytes = Number.MAX_SAFE_INTEGER): Buffer {
    const fd = this.openBlob(digest);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) {
        throw new RpcFault('validation_failed', 'blob_size_exceeded');
      }
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (count === 0) {
          throw new RpcFault('blob_digest_mismatch');
        }
        offset += count;
      }
      if (readSync(fd, Buffer.allocUnsafe(1)) !== 0 || sha256(bytes) !== digest) {
        throw new RpcFault('blob_digest_mismatch');
      }
      return bytes;
    } finally {
      closeSync(fd);
    }
  }

  // Verify the exact opened object, optionally copying it without allocating its full size.
  verify(digest: string, destinationFd?: number): number {
    const fd = this.openBlob(digest);
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(chunkSize);
      let byteLength = 0;
      for (;;) {
        const count = readSync(fd, buffer);
        if (count === 0) {
          break;
        }
        hash.update(buffer.subarray(0, count));
        byteLength += count;
        if (destinationFd !== undefined) {
          let offset = 0;
          while (offset < count) {
            offset += writeSync(destinationFd, buffer, offset, count - offset);
          }
        }
      }
      if (hash.digest('hex') !== digest) {
        throw new RpcFault('blob_digest_mismatch');
      }
      return byteLength;
    } finally {
      closeSync(fd);
    }
  }

  private dirtyMarker(shardDir: string): string {
    return join(this.dataDir, 'tmp', `dirty-${basename(shardDir)}`);
  }

  private persistDirtyShard(shardDir: string): void {
    const marker = this.dirtyMarker(shardDir);
    const fd = openSync(
      marker,
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(dirname(marker));
    this.persistedDirtyShardDirs.add(shardDir);
  }

  private syncDirtyShard(shardDir: string): void {
    if (!this.dirtyShardDirs.has(shardDir)) {
      return;
    }
    try {
      syncDirectory(shardDir);
    } catch (error) {
      // Only failed publications incur marker IO; normal hits and misses remain unchanged.
      this.persistDirtyShard(shardDir);
      throw error;
    }
    if (this.persistedDirtyShardDirs.has(shardDir)) {
      rmSync(this.dirtyMarker(shardDir), { force: true });
      this.persistedDirtyShardDirs.delete(shardDir);
    }
    this.dirtyShardDirs.delete(shardDir);
  }

  async put(params: BlobPutParams): Promise<BlobPutResult> {
    if (params.expectedDigest !== undefined) {
      checkDigest(params.expectedDigest);
    }
    if (typeof params.sourcePath === 'string' && params.contentBase64 === undefined) {
      return this.putPath(params.sourcePath, params.expectedDigest);
    }
    if (typeof params.contentBase64 === 'string' && params.sourcePath === undefined) {
      const bytes = Buffer.from(params.contentBase64, 'base64');
      if (bytes.length > inlineLimit || bytes.toString('base64') !== params.contentBase64) {
        throw new RpcFault('invalid_params', 'invalid_base64');
      }
      return this.putBytes(bytes, params.expectedDigest);
    }
    throw new RpcFault('invalid_params');
  }

  private async putPath(sourcePath: string, expectedDigest?: string): Promise<BlobPutResult> {
    return this.putAuthorizedPath(sourcePath, this.roots, expectedDigest);
  }

  /** Internal workspace handoff; not exposed as an RPC path root. */
  putWorkspaceFile(workspace: string, sourcePath: string): Promise<BlobPutResult> {
    return this.putAuthorizedPath(sourcePath, [workspace]);
  }

  private async putAuthorizedPath(
    sourcePath: string,
    roots: readonly string[],
    expectedDigest?: string,
  ): Promise<BlobPutResult> {
    const path = authorizedPath(sourcePath, roots);
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      throw new RpcFault('path_access_denied');
    }
    try {
      const actualPath = openedPath(fd);
      if (!fstatSync(fd).isFile() || !roots.some(root => within(root, actualPath))) {
        throw new RpcFault('path_access_denied');
      }
      return await this.publish(
        (function* () {
          const buffer = Buffer.allocUnsafe(chunkSize);
          for (;;) {
            const count = readSync(fd, buffer);
            if (!count) {
              return;
            }
            yield buffer.subarray(0, count);
          }
        })(),
        expectedDigest,
      );
    } finally {
      closeSync(fd);
    }
  }

  putBytes(bytes: Uint8Array, expectedDigest?: string): Promise<BlobPutResult> {
    return this.publish([bytes], expectedDigest);
  }

  private async publish(
    chunks: Iterable<Uint8Array>,
    expectedDigest?: string,
  ): Promise<BlobPutResult> {
    if (expectedDigest !== undefined && existsSync(this.path(expectedDigest))) {
      const hash = createHash('sha256');
      let byteLength = 0;
      for (const chunk of chunks) {
        hash.update(chunk);
        byteLength += chunk.length;
      }
      const digest = hash.digest('hex');
      if (digest !== expectedDigest || this.verify(digest) !== byteLength) {
        throw new RpcFault('blob_digest_mismatch');
      }
      this.syncDirtyShard(dirname(this.path(digest)));
      return { digest, byteLength };
    }

    const temporary = join(this.dataDir, 'tmp', `${randomUUID()}.part`);
    const hash = createHash('sha256');
    let byteLength = 0;
    let tempFd: number | undefined;
    try {
      tempFd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      for (const chunk of chunks) {
        hash.update(chunk);
        byteLength += chunk.length;
        let offset = 0;
        while (offset < chunk.length) {
          offset += writeSync(tempFd, chunk, offset, chunk.length - offset);
        }
      }
      const digest = hash.digest('hex');
      if (expectedDigest !== undefined && expectedDigest !== digest) {
        throw new RpcFault('blob_digest_mismatch');
      }
      const destination = this.path(digest);
      const shardDir = dirname(destination);
      if (existsSync(destination)) {
        closeSync(tempFd);
        tempFd = undefined;
        if (this.verify(digest) !== byteLength) {
          throw new RpcFault('blob_digest_mismatch');
        }
        this.syncDirtyShard(shardDir);
        return { digest, byteLength };
      }

      if (!existsSync(shardDir)) {
        ensureDirectory(shardDir);
      }
      if (realpathSync(shardDir) !== shardDir) {
        throw new RpcFault('path_access_denied');
      }
      fsyncSync(tempFd);
      closeSync(tempFd);
      tempFd = undefined;
      this.dirtyShardDirs.add(shardDir);
      renameSync(temporary, destination);
      this.syncDirtyShard(shardDir);
      return { digest, byteLength };
    } finally {
      if (tempFd !== undefined) {
        closeSync(tempFd);
      }
      if (existsSync(temporary)) {
        unlinkSync(temporary);
      }
    }
  }

  get(
    params: BlobGetParams,
    canInline: (digest: string, byteLength: number, base64Length: number) => boolean = () => true,
  ): BlobGetResult {
    const digest = params.digest;
    if (params.inlineBase64) {
      const fd = this.openBlob(digest);
      let size: number;
      try {
        size = fstatSync(fd).size;
      } finally {
        closeSync(fd);
      }
      const base64Length = Math.ceil(size / 3) * 4;
      if (size <= inlineLimit && canInline(digest, size, base64Length)) {
        const bytes = this.read(digest, size);
        return {
          digest,
          byteLength: bytes.length,
          contentBase64: bytes.toString('base64'),
        };
      }
    }
    if (realpathSync(this.stagingDir) !== this.stagingDir) {
      throw new RpcFault('path_access_denied');
    }
    const stagedPath = join(this.stagingDir, `${randomUUID()}.blob`);
    const fd = openSync(
      stagedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      if (!within(this.stagingDir, openedPath(fd))) {
        throw new RpcFault('path_access_denied');
      }
      const byteLength = this.verify(digest, fd);
      return { digest, byteLength, stagedPath };
    } catch (error) {
      unlinkSync(stagedPath);
      throw error;
    } finally {
      closeSync(fd);
    }
  }
}
