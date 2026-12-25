import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { readBoundedPrivateFile, within } from '../storage/paths.js';
import { AGY_HOME, isAgyProfileId, isolatedAgyCommand, stageAgyHome } from './agy-toolchain.js';
import { requireAgentIsolation } from './isolation.js';

function refuse(): never {
  throw new Error('AGY profile unavailable');
}

export function agyProfileDirectory(id: string) {
  if (process.platform !== 'darwin' || !isAgyProfileId(id)) refuse();
  return join(userInfo().homedir, 'Library/Application Support/ADF/agy-profiles', id);
}

export function requireProfileExecutable(executable: string) {
  if (requireAgentIsolation() !== 'seatbelt' || realpathSync(executable) !== executable) refuse();
  execFileSync(
    '/usr/bin/codesign',
    [
      '--verify',
      '--strict',
      '-R=identifier "cli" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
      executable,
    ],
    { stdio: 'ignore', timeout: 15_000 },
  );
}

export function requirePrivateDirectory(root: string) {
  const base = lstatSync(root);
  if (
    !base.isDirectory() ||
    base.uid !== userInfo().uid ||
    (base.mode & 0o077) !== 0 ||
    realpathSync(root) !== root
  )
    refuse();
}

// Only the isolated owner login can populate this new home. Never follow links,
// open a login file or carry a task's writable home, history or configuration forward.
function inventory(root: string, executable: string) {
  requirePrivateDirectory(root);
  const home = join(root, AGY_HOME);
  const gemini = join(home, '.gemini');
  const cli = join(gemini, 'antigravity-cli');
  // Verified on a dedicated AGY 1.5.31 enrollment. Never grant a directory,
  // the onboarding cache, user settings, or files from an unknown layout.
  const credentials = join(cli, 'antigravity-oauth-token-unified');
  const session = join(gemini, 'antigravity-unified-session');
  const stamp = createHash('sha256').update(executable);
  const inspect = (path: string, directory: boolean) => {
    const info = lstatSync(path, { bigint: true });
    if (
      !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n) ||
      info.uid !== BigInt(userInfo().uid) ||
      (info.mode & 0o077n) !== 0n ||
      realpathSync(path) !== path
    )
      refuse();
    stamp.update(JSON.stringify([path, String(info.dev), String(info.ino), String(info.ctimeNs)]));
  };
  for (const directory of [home, gemini, cli]) inspect(directory, true);
  inspect(credentials, false);
  // Preserve the enrollment fingerprint without exposing this file to tasks.
  const cache = join(cli, 'cache');
  if (lstatSync(cache, { throwIfNoEntry: false })) {
    inspect(cache, true);
    inspect(join(cache, 'onboarding.json'), false);
  }
  inspect(session, false);
  return { home, files: [credentials, session], stamp: stamp.digest('hex') };
}

export function profileStamp(root: string, executable: string) {
  return inventory(root, executable).stamp;
}

function activeProfile(root: string, executable: string) {
  requirePrivateDirectory(root);
  const marker = join(root, 'active');
  const state = lstatSync(marker);
  if (
    !state.isFile() ||
    state.uid !== userInfo().uid ||
    (state.mode & 0o077) !== 0 ||
    state.size !== 64 ||
    state.nlink !== 1
  )
    refuse();
  const source = inventory(root, executable);
  if (readBoundedPrivateFile(marker, 64).toString() !== source.stamp) refuse();
  return source;
}

export function stageProfileLinks(root: string, executable: string, home: string) {
  requirePrivateDirectory(home);
  if (within(root, home) || within(home, root) || readdirSync(home).length) refuse();
  const source = activeProfile(root, executable);
  for (const file of source.files) {
    const link = join(home, relative(source.home, file));
    mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
    if (realpathSync(dirname(link)) !== dirname(link)) refuse();
    symlinkSync(file, link);
  }
  return source.files;
}

// Check the local grant before claiming an attempt, then recheck it at launch.
// The signed CLI alone checks the Google session in the supervised workspace.
export function requireProfileGrant(executable: string, id: string) {
  try {
    requireProfileExecutable(executable);
    activeProfile(agyProfileDirectory(id), executable);
  } catch {
    refuse();
  }
}

export function useAgyProfile(executable: string, id: string, workspace: string) {
  try {
    requireProfileExecutable(executable);
    const root = agyProfileDirectory(id);
    if (within(workspace, root) || within(root, workspace)) refuse();
    return stageProfileLinks(root, executable, join(workspace, AGY_HOME));
  } catch {
    refuse();
  }
}

/** Owner diagnostic: no login, no model and no stream containing the account name. */
export function checkAgyProfile(executable: string, id: string) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'adf-agy-status-')));
  try {
    const env = stageAgyHome(workspace, { AGY_AUTH: 'profile', AGY_PROFILE: id }, true);
    const profileFiles = useAgyProfile(executable, id, workspace);
    const command = isolatedAgyCommand(executable, ['login', '--status'], workspace, {
      profileFiles,
      temporaryLogin: true,
    });
    execFileSync(command.executable, command.args, {
      cwd: workspace,
      stdio: 'ignore',
      timeout: 15_000,
      env: {
        ...env,
        TMPDIR: workspace,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
        LANG: 'C',
      },
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
