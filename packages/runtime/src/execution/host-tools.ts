import { execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/** Resolve an owner-configured tool. Never use this as authorization for workflow input. */
function resolveConfiguredHostTool(configured: string, preserveInvocationPath: boolean): string {
  const paths = isAbsolute(configured)
    ? [configured]
    : !configured || configured.includes('/') || configured.includes('\\')
      ? []
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map(root => join(root, configured));
  for (const path of paths) {
    try {
      const resolved = realpathSync(path);
      accessSync(resolved, constants.X_OK);
      if (statSync(resolved).isFile()) {
        return preserveInvocationPath ? path : resolved;
      }
    } catch {
      // Continue only through the owner's absolute PATH entries.
    }
  }
  throw new Error(`Host tool unavailable: ${configured}`);
}

export function resolveHostTool(configured: string): string {
  return resolveConfiguredHostTool(configured, false);
}

export function hostToolProbeEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR, LANG, LC_ALL, DEVELOPER_DIR, SDKROOT } = process.env;
  return { PATH, HOME, TMPDIR, LANG, LC_ALL, DEVELOPER_DIR, SDKROOT };
}

export function hostToolVersion(executable: string): string {
  const version = execFileSync(executable, ['--version'], {
    env: hostToolProbeEnvironment(),
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 16 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .split(/\r?\n/)[0]
    ?.trim();
  if (!version) {
    throw new Error(`Host tool version unavailable: ${executable}`);
  }
  return version;
}

export function hostPython(): string {
  return resolveHostTool(process.env.ADF_PYTHON ?? 'python3');
}

export function hostCompiler(): string {
  // Compiler drivers such as Clang select C++ linking from the invocation name.
  // Validate the resolved target, but retain the configured executable entrypoint.
  return resolveConfiguredHostTool(process.env.ADF_TEST_CXX ?? process.env.CXX ?? 'clang++', true);
}
