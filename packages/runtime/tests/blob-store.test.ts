import { createHash } from 'node:crypto';
import {
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobStore } from '../src/index.js';
import { openedPath } from '../src/storage/paths.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) };
});
const realFsync = (await vi.importActual<typeof import('node:fs')>('node:fs')).fsyncSync;

let directory: string;
let store: BlobStore;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'adf-cas-'));
  store = new BlobStore(join(directory, 'data'));
});
afterEach(() => {
  vi.mocked(fsyncSync).mockReset();
  vi.mocked(fsyncSync).mockImplementation(realFsync);
  rmSync(directory, { recursive: true, force: true });
});

describe('Blob CAS', () => {
  it('publishes raw binary bytes and recovers them in a new store without original files', async () => {
    const bytes = Buffer.from([0, 255, 12, 0, 100]);
    const digest = createHash('sha256').update(bytes).digest('hex');
    expect(
      await store.put({ contentBase64: bytes.toString('base64'), expectedDigest: digest }),
    ).toStrictEqual({ digest, byteLength: bytes.length });
    const target = join(store.dataDir, 'blobs', 'sha256', digest.slice(0, 2), digest);
    expect(readFileSync(target)).toStrictEqual(bytes);
    expect(await store.put({ contentBase64: bytes.toString('base64') })).toStrictEqual({
      digest,
      byteLength: bytes.length,
    });
    const reopened = new BlobStore(store.dataDir);
    expect(reopened.get({ digest, inlineBase64: true })).toStrictEqual({
      digest,
      byteLength: bytes.length,
      contentBase64: bytes.toString('base64'),
    });
  });

  it('rejects mismatches, invalid digest/base64, absent blobs and corruption', async () => {
    const bytes = Buffer.from('value');
    const digest = createHash('sha256').update(bytes).digest('hex');
    await expect(
      store.put({ contentBase64: bytes.toString('base64'), expectedDigest: 'a'.repeat(64) }),
    ).rejects.toMatchObject({ rpcError: { code: -32031 } });
    const target = join(store.dataDir, 'blobs', 'sha256', digest.slice(0, 2), digest);
    expect(existsSync(target)).toBe(false);
    expect(() => store.get({ digest })).toThrow('blob_not_found');
    expect(() => store.get({ digest: '../outside' })).toThrow('invalid_digest');
    await expect(store.put({ contentBase64: 'not!base64' })).rejects.toThrow('invalid_base64');
    await store.putBytes(bytes);
    expect(() => store.read(digest, bytes.length - 1)).toThrow('blob_size_exceeded');
    writeFileSync(target, 'wrong');
    expect(() => store.get({ digest })).toThrow('blob_digest_mismatch');
    await expect(store.putBytes(bytes)).rejects.toThrow('blob_digest_mismatch');
    expect(readFileSync(target, 'utf8')).toBe('wrong');
  });

  it('retries fanout directory synchronization after an interrupted startup', () => {
    const root = join(store.dataDir, 'blobs', 'sha256');
    const sentinel = join(root, '.fanout-synced');
    rmSync(sentinel);
    rmSync(join(root, 'ff'), { recursive: true });
    // Reproduce a failed startup with buckets already present but not durably published.
    vi.mocked(fsyncSync).mockClear();
    vi.mocked(fsyncSync).mockImplementationOnce(fd => {
      expect(openedPath(fd)).toBe(root);
      expect(fstatSync(fd).isDirectory()).toBe(true);
      expect(readdirSync(root)).toHaveLength(256);
      throw new Error('injected fanout fsync failure');
    });
    expect(() => new BlobStore(store.dataDir)).toThrow('injected fanout fsync failure');
    expect(existsSync(sentinel)).toBe(false);
    const directorySyncs: string[] = [];
    vi.mocked(fsyncSync).mockImplementation(fd => {
      realFsync(fd);
      if (fstatSync(fd).isDirectory()) {
        directorySyncs.push(openedPath(fd));
      }
    });
    new BlobStore(store.dataDir);
    expect(directorySyncs).toStrictEqual([
      root,
      join(store.dataDir, 'blobs'),
      store.stagingDir,
      join(store.dataDir, 'tmp'),
      store.dataDir,
      join(store.dataDir, '..'),
      root,
    ]);
    expect(existsSync(sentinel)).toBe(true);
    vi.mocked(fsyncSync).mockClear();
    new BlobStore(store.dataDir);
    expect(fsyncSync).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'retries a dirty shard before returning a cache hit (expectedDigest=%s)',
    async expected => {
      const bytes = Buffer.from('interrupted publication');
      const digest = createHash('sha256').update(bytes).digest('hex');
      const target = join(store.dataDir, 'blobs', 'sha256', digest.slice(0, 2), digest);
      vi.mocked(fsyncSync)
        .mockImplementationOnce(realFsync)
        .mockImplementationOnce(fd => {
          expect(fstatSync(fd).isDirectory()).toBe(true);
          expect(existsSync(target)).toBe(true);
          expect(openedPath(fd)).toBe(join(store.dataDir, 'blobs', 'sha256', digest.slice(0, 2)));
          throw new Error('injected shard fsync failure');
        });
      await expect(store.putBytes(bytes)).rejects.toThrow('injected shard fsync failure');
      const params = {
        contentBase64: bytes.toString('base64'),
        ...(expected ? { expectedDigest: digest } : {}),
      };
      vi.mocked(fsyncSync).mockImplementationOnce(fd => {
        expect(fstatSync(fd).isDirectory()).toBe(true);
        throw new Error('retry also failed');
      });
      await expect(store.put(params)).rejects.toThrow('retry also failed');
      vi.mocked(fsyncSync).mockClear();
      expect(await store.put(params)).toStrictEqual({ digest, byteLength: bytes.length });
      expect(fsyncSync).toHaveBeenCalledTimes(1);
      vi.mocked(fsyncSync).mockClear();
      await store.put(params);
      expect(fsyncSync).not.toHaveBeenCalled();
    },
  );

  it('repairs the full directory chain when sha256 creation did not synchronize blobs', () => {
    const fresh = join(directory, 'interrupted');
    vi.mocked(fsyncSync).mockImplementation(fd => {
      const path = openedPath(fd);
      if (path.endsWith('/interrupted/blobs') && existsSync(join(path, 'sha256'))) {
        throw new Error('injected blobs parent fsync failure');
      }
      realFsync(fd);
    });
    expect(() => new BlobStore(fresh)).toThrow('injected blobs parent fsync failure');
    const root = join(fresh, 'blobs', 'sha256');
    expect(existsSync(root)).toBe(true);
    expect(existsSync(join(root, '.fanout-synced'))).toBe(false);
    const synced: string[] = [];
    vi.mocked(fsyncSync).mockImplementation(fd => {
      realFsync(fd);
      if (fstatSync(fd).isDirectory()) {
        synced.push(openedPath(fd));
      }
    });
    const reopened = new BlobStore(fresh);
    expect(synced).toStrictEqual([
      join(reopened.dataDir, 'blobs', 'sha256'),
      join(reopened.dataDir, 'blobs'),
      reopened.stagingDir,
      join(reopened.dataDir, 'tmp'),
      reopened.dataDir,
      join(reopened.dataDir, '..'),
      join(reopened.dataDir, 'blobs', 'sha256'),
    ]);
    expect(existsSync(join(root, '.fanout-synced'))).toBe(true);
  });

  it('persists a failed shard sync and repairs it on reopening before accepting a hit', async () => {
    const bytes = Buffer.from('cross-instance retry');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const bucket = digest.slice(0, 2);
    const shard = join(store.dataDir, 'blobs', 'sha256', bucket);
    const marker = join(store.dataDir, 'tmp', `dirty-${bucket}`);
    vi.mocked(fsyncSync).mockImplementation(fd => {
      if (openedPath(fd) === shard) {
        throw new Error('injected shard fsync failure');
      }
      realFsync(fd);
    });
    await expect(store.putBytes(bytes)).rejects.toThrow('injected shard fsync failure');
    expect(existsSync(marker)).toBe(true);
    expect(() => new BlobStore(store.dataDir)).toThrow('injected shard fsync failure');
    expect(existsSync(marker)).toBe(true);
    const synced: string[] = [];
    vi.mocked(fsyncSync).mockImplementation(fd => {
      realFsync(fd);
      synced.push(openedPath(fd));
    });
    const reopened = new BlobStore(store.dataDir);
    expect(await reopened.putBytes(bytes, digest)).toStrictEqual({
      digest,
      byteLength: bytes.length,
    });
    expect(synced).toStrictEqual([shard]);
    expect(existsSync(marker)).toBe(false);
    // The original instance may still remember the shard after another instance repaired it.
    expect(await store.putBytes(bytes, digest)).toStrictEqual({ digest, byteLength: bytes.length });
    expect(synced).toStrictEqual([shard, shard]);
    // If another instance cleaned the marker and the original instance fails again in the same
    // bucket, persistDirtyShard must recreate the marker so a third instance still repairs it.
    let secondBytes = Buffer.from('second-0');
    let secondDigest = createHash('sha256').update(secondBytes).digest('hex');
    for (let attempt = 1; secondDigest.slice(0, 2) !== bucket; attempt += 1) {
      secondBytes = Buffer.from(`second-${attempt}`);
      secondDigest = createHash('sha256').update(secondBytes).digest('hex');
    }
    vi.mocked(fsyncSync).mockImplementation(fd => {
      if (openedPath(fd) === shard) {
        throw new Error('injected second shard fsync failure');
      }
      realFsync(fd);
    });
    await expect(store.putBytes(secondBytes)).rejects.toThrow(
      'injected second shard fsync failure',
    );
    expect(existsSync(marker)).toBe(true);
    const repairedThird: string[] = [];
    vi.mocked(fsyncSync).mockImplementation(fd => {
      realFsync(fd);
      repairedThird.push(openedPath(fd));
    });
    const third = new BlobStore(store.dataDir);
    expect(await third.putBytes(secondBytes, secondDigest)).toStrictEqual({
      digest: secondDigest,
      byteLength: secondBytes.length,
    });
    expect(repairedThird).toStrictEqual([shard]);
    expect(existsSync(marker)).toBe(false);
    vi.mocked(fsyncSync).mockClear();
    const clean = new BlobStore(store.dataDir);
    await clean.putBytes(bytes, digest);
    expect(fsyncSync).not.toHaveBeenCalled();
  });

  it('streams large cache hits and exports and removes failed staging files', async () => {
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 3, 0x5a);
    const { digest } = await store.putBytes(bytes);
    const read = vi.spyOn(store, 'read').mockImplementation(() => {
      throw new Error('whole object read');
    });
    expect(await store.putBytes(bytes, digest)).toStrictEqual({ digest, byteLength: bytes.length });
    expect(await store.putBytes(bytes)).toStrictEqual({ digest, byteLength: bytes.length });
    const exported = store.get({ digest, inlineBase64: true });
    expect(exported).toHaveProperty('stagedPath');
    if ('stagedPath' in exported) {
      expect(readFileSync(exported.stagedPath)).toStrictEqual(bytes);
    }
    expect(read).not.toHaveBeenCalled();
    const before = readdirSync(store.stagingDir);
    writeFileSync(
      join(store.dataDir, 'blobs', 'sha256', digest.slice(0, 2), digest),
      Buffer.alloc(bytes.length, 0x4b),
    );
    expect(() => store.get({ digest })).toThrow('blob_digest_mismatch');
    expect(readdirSync(store.stagingDir)).toStrictEqual(before);
    await expect(store.putBytes(bytes, digest)).rejects.toThrow('blob_digest_mismatch');
  });

  it('accepts explicitly authorized roots only and refuses nested symlink escapes', async () => {
    const authorized = join(directory, 'approved');
    const outside = join(directory, 'private');
    mkdirSync(authorized);
    mkdirSync(outside);
    const file = join(authorized, 'file');
    writeFileSync(file, 'approved');
    writeFileSync(join(outside, 'file'), 'private');
    await expect(store.put({ sourcePath: file })).rejects.toThrow('path_access_denied');
    const restricted = new BlobStore(store.dataDir, [authorized]);
    const stored = await restricted.put({ sourcePath: file });
    expect(restricted.read(stored.digest).toString()).toBe('approved');
    symlinkSync(outside, join(authorized, 'escape'));
    await expect(
      restricted.put({ sourcePath: join(authorized, 'escape', 'file') }),
    ).rejects.toThrow('path_access_denied');
  });
});
