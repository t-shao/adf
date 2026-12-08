import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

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

export function normalizeDataDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const dataDir = realpathSync(path);
  chmodSync(dataDir, 0o700);
  return dataDir;
}

export class OwnerLock {
  readonly socketPath: string;
  private active = true;
  private writerOpen = false;

  private constructor(
    readonly dataDir: string,
    private readonly lock: FileLock,
  ) {
    this.socketPath = join(dataDir, 'driver.sock');
  }

  static tryAcquire(path: string): OwnerLock | undefined {
    const dataDir = normalizeDataDir(path);
    const lock = FileLock.tryAcquire(join(dataDir, 'driver.lock'));
    if (!lock) {
      return undefined;
    }
    const owner = new OwnerLock(dataDir, lock);
    try {
      lock.writeDiagnostic({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        driverVersion: '0.1.0',
        socketPath: owner.socketPath,
      });
      return owner;
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  assertHeld(): void {
    if (!this.active) {
      throw new Error('Driver ownership is no longer held');
    }
  }

  attachWriter(): void {
    this.assertHeld();
    if (this.writerOpen) {
      throw new Error('Driver already has a SQLite writer');
    }
    this.writerOpen = true;
  }

  detachWriter(): void {
    this.writerOpen = false;
  }

  release(): void {
    if (this.writerOpen) {
      throw new Error('Close SQLite before releasing ownership');
    }
    this.active = false;
    this.lock.release();
  }
}
