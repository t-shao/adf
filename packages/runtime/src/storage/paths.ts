import { readlinkSync, realpathSync } from 'node:fs';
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
