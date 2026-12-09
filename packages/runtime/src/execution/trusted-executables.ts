import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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
  private readonly systemExecutable: string | undefined;
  private readonly defaultExecutable: string | undefined;

  constructor(
    private readonly name: string,
    private readonly label: string,
    configured: readonly string[] = [],
    allowSystem = false,
  ) {
    for (const path of configured) {
      // A missing host configuration is not authority to execute a different path.
      try {
        this.trusted.add(executableRealpath(path));
      } catch {}
    }
    if (name === 'agy' && this.trusted.size === 1) {
      this.defaultExecutable = [...this.trusted][0];
    }
    if (allowSystem) {
      for (const path of (process.env.PATH ?? '').split(':').filter(isAbsolute)) {
        try {
          this.systemExecutable = executableRealpath(join(path, name));
          this.trusted.add(this.systemExecutable);
          break;
        } catch {}
      }
    }
  }

  resolve(configured: unknown): string {
    const requested =
      configured === undefined || configured === this.name
        ? (this.systemExecutable ?? this.defaultExecutable)
        : configured;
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

export function requiresConfirmedSubmit(runnerId: string): boolean {
  return runnerId === 'codex' || runnerId === 'agy';
}
