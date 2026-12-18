import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  openSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
interface LockHelper {
  tryLock(fd: number): boolean;
  unlock(fd: number): void;
}

function helper(): LockHelper {
  return require('../../dist/file-lock.node') as LockHelper;
}

export class FileLock {
  private fd: number | undefined;

  private constructor(fd: number) {
    this.fd = fd;
  }

  static tryAcquire(path: string, create = true): FileLock | undefined {
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0),
      0o600,
    );
    try {
      if (!fstatSync(fd).isFile()) {
        throw new Error('Lock path must be a regular file');
      }
      if (helper().tryLock(fd)) {
        return new FileLock(fd);
      }
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    closeSync(fd);
    return undefined;
  }

  writeDiagnostic(value: unknown): void {
    if (this.fd === undefined) {
      throw new Error('Lock already released');
    }
    fchmodSync(this.fd, 0o600);
    ftruncateSync(this.fd, 0);
    writeFileSync(this.fd, JSON.stringify(value));
  }

  release(): void {
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      try {
        helper().unlock(fd);
      } finally {
        closeSync(fd);
      }
    }
  }
}
