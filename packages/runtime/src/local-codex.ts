import { execFileSync } from 'node:child_process';
import {
  type BigIntStats,
  fstatSync,
  lstatSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { computeCanonicalDigest } from '@adf/kernel';
import { FileLock } from './storage/owner-lock.js';
import { withPrivateFile } from './storage/paths.js';

export const localCodexNotice =
  'ADF unisolated with your current Codex login. Agents run as your non-root OS user without OS isolation. ' +
  'Model output can reach every file, credential, service and network available to you, even for a read-only task. ' +
  'ADF stages auth.json in each private attempt workspace. Use only trusted inputs, tools and private run directories. ' +
  'This consent applies to the same host, account, policy and login file version until expiry or revocation. ' +
  'It grants no rights to data, transfers, models, proxy services, devices, publication or retention. Obtain separate authorization. ' +
  'Each Agent action still requires approval. Results are never evidence of isolation.';

export const maxLocalHours = 720;
const loginLimit = 1024 * 1024;

export interface LocalCodexBinding {
  readonly policy: string;
  readonly login: string;
}

// The dedicated deployment's legacy fingerprint may lack a machine identifier.
function machineIdentity(): string {
  let identity: string | undefined;
  if (process.platform === 'linux') {
    identity = readFileSync('/etc/machine-id', 'utf8').trim();
  } else if (process.platform === 'darwin') {
    const hardware = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
      encoding: 'utf8',
      env: { LC_ALL: 'C' },
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    identity = /"IOPlatformUUID"\s*=\s*"([0-9a-f-]+)"/i.exec(hardware)?.[1]?.replaceAll('-', '');
  }
  if (!identity || !/^[0-9a-f]{32}$/i.test(identity) || /^0+$/.test(identity))
    throw new Error('Local Codex requires a stable machine identifier');
  return identity;
}

let machine: string | undefined;
export function localPolicyBinding(path: string, source: string): string {
  machine ??= machineIdentity();
  const { uid, username } = userInfo();
  return computeCanonicalDigest([machine, uid, username, realpathSync(path), source]);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validProxy(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const { protocol, origin, port } = new URL(value);
  return (
    (protocol === 'http:' || protocol === 'https:') &&
    port !== '0' &&
    (value === origin || value === `${origin}/`)
  );
}

// Only this grant accepts an explicit proxy. No ambient variables, API keys or other adapters.
export function localCodexCredentials(raw: unknown) {
  if (!record(raw) || Object.keys(raw).length !== 1 || !record(raw.codex)) {
    throw new Error('Local authorization requires only debugCredentials.codex');
  }
  const { CODEX_HOME, HTTPS_PROXY } = raw.codex;
  if (
    typeof CODEX_HOME !== 'string' ||
    !isAbsolute(CODEX_HOME) ||
    !Object.keys(raw.codex).every(name => name === 'CODEX_HOME' || name === 'HTTPS_PROXY') ||
    (HTTPS_PROXY !== undefined && !validProxy(HTTPS_PROXY))
  ) {
    throw new Error(
      'Expected an absolute CODEX_HOME and optionally a canonical anonymous HTTP(S) proxy origin',
    );
  }
  const codex = Object.freeze({ CODEX_HOME, ...(HTTPS_PROXY !== undefined && { HTTPS_PROXY }) });
  return Object.freeze({ codex });
}

function loginVersion(home: string, auth: BigIntStats): string {
  if (
    !auth.isFile() ||
    auth.nlink !== 1n ||
    auth.size < 1n ||
    auth.size > BigInt(loginLimit) ||
    (auth.mode & 0o077n) !== 0n ||
    auth.uid !== BigInt(userInfo().uid)
  ) {
    throw new Error('Expected a private, owner-controlled auth.json');
  }
  return computeCanonicalDigest([
    home,
    ...[auth.dev, auth.ino, auth.size, auth.ctimeNs].map(String),
  ]);
}

// Bind file metadata only. Never open a credential while the owner reviews the policy.
export function localLoginVersion(policy: string, home: string) {
  if (lstatSync(join(dirname(policy), 'consent.revoked'), { throwIfNoEntry: false })) {
    throw new Error('Local Codex consent revoked');
  }
  const directory = lstatSync(home);
  if (
    realpathSync(home) !== home ||
    !directory.isDirectory() ||
    (directory.mode & 0o022) !== 0 ||
    directory.uid !== process.getuid?.()
  ) {
    throw new Error('Expected an owner-controlled canonical CODEX_HOME');
  }
  const auth = lstatSync(join(home, 'auth.json'), { bigint: true });
  // Two equal-length writes in one filesystem tick can share even a nanosecond ctime.
  return { digest: loginVersion(home, auth), stableAt: Number(auth.ctimeMs) + 1001 };
}

export function stageLocalLogin(home: string, destination: string, approved: string) {
  withPrivateFile(join(home, 'auth.json'), loginLimit, (fd, size) => {
    const check = () => {
      if (loginVersion(home, fstatSync(fd, { bigint: true })) !== approved)
        throw new Error('Local Codex login changed');
    };
    check();
    const bytes = Buffer.alloc(size);
    try {
      if (readSync(fd, bytes) !== size) throw new Error('Incomplete local Codex login');
      check();
      writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    } finally {
      bytes.fill(0);
    }
  });
}

// The synchronous dispatch to the supervisor and revocation share one short critical section.
export function withLocalConsentLock<T>(path: string, work: () => T): T {
  const lock = FileLock.tryAcquire(join(dirname(path), 'consent.lock'));
  if (!lock) throw new Error('Local consent is busy. Retry the operation.');
  try {
    return work();
  } finally {
    lock.release();
  }
}
