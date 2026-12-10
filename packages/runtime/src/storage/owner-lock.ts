import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { RpcFault } from '@adf/protocol';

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

/** Recorded deployment of one data directory; isolation evidence never mixes. */
export function recordedDeployment(dataDir: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'deployment.json'), 'utf8')) as {
      deployment?: unknown;
    };
    return typeof raw.deployment === 'string' ? raw.deployment : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pin the deployment on first ownership. A data directory therefore holds either
 * isolated or unisolated history, never both, which is what keeps comparisons and
 * reports honest. Only the isolation boundary is enforced here: `standard` and
 * `trusted-only` keep their existing admission checks, so a restricted owner still
 * reaches the bundle validation that rejects its incompatible unfinished runs.
 */
export function pinDeployment(dataDir: string, deployment: string): void {
  const recorded = recordedDeployment(dataDir);
  if (recorded !== undefined) {
    if (recorded !== deployment && (recorded === 'unisolated' || deployment === 'unisolated')) {
      throw new RpcFault(
        'deployment_mismatch',
        `Data directory was recorded as ${recorded}; use a separate data directory for ${deployment}`,
      );
    }
    return;
  }
  try {
    writeFileSync(join(dataDir, 'deployment.json'), JSON.stringify({ deployment }), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    // Another owner won the race; its recorded deployment is authoritative.
    const raced = recordedDeployment(dataDir);
    if (raced !== deployment && (raced === 'unisolated' || deployment === 'unisolated')) {
      throw new RpcFault(
        'deployment_mismatch',
        `Data directory was recorded as ${raced ?? 'unknown'}; use a separate data directory for ${deployment}`,
      );
    }
    if (raced === undefined) {
      throw error;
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
