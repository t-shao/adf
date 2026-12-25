import { createHash } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';
import { RpcFault } from '@adf/protocol';

function executableRealpath(path: string): string {
  const real = realpathSync(path);
  accessSync(real, constants.X_OK);
  if (!statSync(real).isFile()) {
    throw new Error('Not an executable file');
  }
  return real;
}

export class TrustedExecutables {
  private readonly trusted = new Set<string>();
  private readonly defaultExecutable: string | undefined;

  constructor(
    private readonly name: string,
    private readonly label: string,
    configured: readonly string[] = [],
    defaultToSingle = false,
  ) {
    for (const path of configured) {
      // A missing host configuration is not authority to execute a different path.
      try {
        this.trusted.add(executableRealpath(path));
      } catch {}
    }
    if (defaultToSingle && this.trusted.size === 1) {
      this.defaultExecutable = [...this.trusted][0];
    }
  }

  resolve(configured: unknown): string {
    const requested =
      configured === undefined || configured === this.name ? this.defaultExecutable : configured;
    try {
      if (typeof requested === 'string' && isAbsolute(requested)) {
        const real = executableRealpath(requested);
        if (this.trusted.has(real)) {
          return real;
        }
      }
    } catch {
      // Refuse unavailable or changed paths without spawning a probe.
    }
    throw new RpcFault('validation_failed', `Untrusted ${this.label} executable`);
  }
}

export type Fingerprints = Map<string, { version: string; digest: string }>;

export function executableFingerprint(path: string, cache?: Fingerprints) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const revision = () => {
      const file = fstatSync(fd, { bigint: true });
      if (!file.isFile())
        throw new Error('Agent requires an absolute path to a regular executable');
      return {
        version: [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('.'),
        // Linux can assign identical timestamps to two writes within one tick.
        // Only cache a revision after its ctime second has fully elapsed.
        stable: process.platform !== 'linux' || file.ctimeMs < BigInt(Date.now() - 1000),
      };
    };
    const { version, stable } = revision();
    const saved = stable ? cache?.get(path) : undefined;
    if (saved?.version === version) return saved.digest;
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const bytes = readSync(fd, chunk);
      if (!bytes) break;
      hash.update(chunk.subarray(0, bytes));
    }
    if (revision().version !== version)
      throw new Error('Agent executable changed during inspection');
    const digest = hash.digest('hex');
    if (stable) cache?.set(path, { version, digest });
    return digest;
  } finally {
    closeSync(fd);
  }
}
