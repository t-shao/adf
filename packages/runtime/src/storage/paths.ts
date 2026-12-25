import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
import { RpcFault } from '@adf/protocol';

const require = createRequire(import.meta.url);
let cachedDarwinHelper: { openedPath(fd: number): string } | undefined;

function darwinHelper(): { openedPath(fd: number): string } {
  if (!cachedDarwinHelper) {
    cachedDarwinHelper = require('../../dist/opened-path.node') as {
      openedPath(fd: number): string;
    };
  }
  return cachedDarwinHelper;
}

export function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function openedPath(fd: number): string {
  try {
    if (process.platform === 'linux') {
      return readlinkSync(`/proc/self/fd/${fd}`);
    }
    if (process.platform === 'darwin') {
      return darwinHelper().openedPath(fd);
    }
  } catch {
    throw new RpcFault('path_access_denied');
  }
  throw new RpcFault('path_access_denied');
}

export function authorizedPath(path: string, roots: readonly string[]): string {
  try {
    const resolved = realpathSync(path);
    if (roots.some(root => within(root, resolved))) {
      return resolved;
    }
  } catch {
    throw new RpcFault('path_access_denied');
  }
  throw new RpcFault('path_access_denied');
}

/** Keep all reads on the checked descriptor, including streamed transcripts. */
export function withPrivateFile<T>(
  path: string,
  limit: number,
  read: (fd: number, size: number) => T,
): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.nlink !== 1 || openedPath(fd) !== path || stats.size > limit) {
      throw new Error('Invalid private file');
    }
    const value = read(fd, stats.size);
    if (fstatSync(fd).size !== stats.size) throw new Error('Private file changed during read');
    return value;
  } finally {
    closeSync(fd);
  }
}

export function readBoundedPrivateFile(path: string, limit: number): Buffer {
  return withPrivateFile(path, limit, (fd, size) => {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, bytes, offset, size - offset, null);
      if (!count) throw new Error('Private file truncated');
      offset += count;
    }
    return bytes;
  });
}
