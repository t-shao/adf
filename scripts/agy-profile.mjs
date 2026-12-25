// Local owner only. The trusted CLI performs OAuth. Neither the host nor the
// terminal gets the browser link, callback code or contents of any login file.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  agyProfileDirectory,
  checkAgyProfile,
  profileStamp,
  requirePrivateDirectory,
  requireProfileExecutable,
} from '../packages/runtime/dist/execution/agy-profile.js';
import {
  isolatedAgyCommand,
  stageAgyHome,
} from '../packages/runtime/dist/execution/agy-toolchain.js';

function login(executable) {
  requireProfileExecutable(executable);
  const id = randomUUID();
  const root = agyProfileDirectory(id);
  const base = dirname(root);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  requirePrivateDirectory(base);
  mkdirSync(root, { mode: 0o700 });
  try {
    const temp = join(root, 'tmp');
    mkdirSync(temp, { mode: 0o700 });
    const env = {
      ...stageAgyHome(root, { AGY_AUTH: 'browser' }, true),
      TMPDIR: temp,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
      LANG: 'C',
    };
    const command = isolatedAgyCommand(executable, ['login'], root, { temporaryLogin: true });
    console.log('Complete AGY sign-in in the Google browser window.');
    const result = spawnSync(command.executable, command.args, {
      cwd: root,
      env,
      stdio: 'ignore',
      timeout: 300_000,
      killSignal: 'SIGKILL',
    });
    if (result.status !== 0) throw new Error('AGY login did not complete');
    rmSync(temp, { recursive: true, force: true });
    writeFileSync(join(root, 'active'), profileStamp(root, executable), { flag: 'wx', mode: 0o600 });
    checkAgyProfile(executable, id);
  } catch (error) {
    // Never leave a new grant enabled if the fresh sandbox rejected it.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  console.log('Google login completed. ADF profile ID:', id);
  console.log('AGY profile ready in a fresh sandbox.');
}

process.umask(0o077);
const [operation, target, profile, ...other] = process.argv.slice(2);
try {
  if (operation === 'disable' && target && profile === undefined) {
    const root = agyProfileDirectory(target);
    requirePrivateDirectory(root);
    renameSync(join(root, 'active'), join(root, 'disabled'));
    console.log('Disabled for new ADF attempts. Existing Google sessions were not signed out.');
  } else if (operation === 'login' && isAbsolute(target ?? '') && profile === undefined) {
    login(realpathSync(target));
  } else if (operation === 'check' && isAbsolute(target ?? '') && profile && !other.length) {
    checkAgyProfile(realpathSync(target), profile);
    console.log('AGY profile ready in a fresh sandbox.');
  } else {
    console.error('Usage: node scripts/agy-profile.mjs login /path/to/agy | check /path/to/agy ID | disable ID');
    process.exitCode = 2;
  }
} catch {
  console.error('AGY profile unavailable. Check isolation, Google signature, local grant and sign-in.');
  process.exitCode = 1;
}
