import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  profileStamp,
  requireProfileExecutable,
  stageProfileLinks,
} from '../src/execution/agy-profile.js';
import { AGY_HOME, isolatedAgyCommand, prepareAgyHome } from '../src/execution/agy-toolchain.js';

const id = '11111111-1111-4111-8111-111111111111';
const grant = { AGY_AUTH: 'profile', AGY_PROFILE: id };
const cleanup: string[] = [];
function fresh() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adf-profile-test-')));
  cleanup.push(root);
  return root;
}
afterEach(() => {
  for (const root of cleanup.splice(0)) rmSync(root, { recursive: true, force: true });
});

function syntheticProfile(cache = true) {
  const root = fresh();
  const directory = join(root, AGY_HOME, '.gemini/antigravity-cli');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'antigravity-oauth-token-unified');
  const session = join(root, AGY_HOME, '.gemini/antigravity-unified-session');
  writeFileSync(session, 'public fixture', { mode: 0o600 });
  if (cache) {
    mkdirSync(join(directory, 'cache'), { mode: 0o700 });
    writeFileSync(join(directory, 'cache/onboarding.json'), '{}', { mode: 0o600 });
  }
  writeFileSync(join(directory, 'settings.json'), '{}', { mode: 0o600 });
  writeFileSync(file, 'public fixture\n', { mode: 0o600 });
  const active = join(root, 'active');
  writeFileSync(active, profileStamp(root, 'fixture'), { mode: 0o600 });
  const stage = (executable = 'fixture') => {
    const workspace = fresh();
    const env = prepareAgyHome(workspace, grant, true);
    const home = join(workspace, AGY_HOME);
    expect(env).toEqual({ HOME: home, AGY_HOME: home, XDG_CONFIG_HOME: home });
    const files = stageProfileLinks(root, executable, home);
    return {
      workspace,
      files,
      env,
      link: join(home, '.gemini/antigravity-cli/antigravity-oauth-token-unified'),
    };
  };
  return { root, file, session, active, stage };
}

it.each([true, false])(
  'shares only the two approved references across two disposable homes (cache %s)',
  cache => {
    const { root, file, session, active, stage } = syntheticProfile(cache);
    const first = stage();
    const previous = join(first.workspace, AGY_HOME, 'session');
    writeFileSync(previous, 'first');
    const second = stage();
    for (const task of [first, second]) {
      expect(task.files).toEqual([file, session]);
      expect(existsSync(join(task.workspace, AGY_HOME, '.gemini/antigravity-cli/cache'))).toBe(
        false,
      );
      expect(
        existsSync(join(task.workspace, AGY_HOME, '.gemini/antigravity-cli/settings.json')),
      ).toBe(false);
      expect(realpathSync(task.link)).toBe(file);
    }
    expect(existsSync(join(second.workspace, AGY_HOME, 'session'))).toBe(false);
    rmSync(first.workspace, { recursive: true });
    expect(readFileSync(second.link, 'utf8')).toBe('public fixture\n');
    expect(() => stage('substituted')).toThrow();
    renameSync(active, join(root, 'disabled'));
    expect(() => stage()).toThrow();
  },
);

it('refuses aliased or pre-populated task homes before creating any references', () => {
  const { root } = syntheticProfile();
  const workspace = fresh();
  const other = fresh();
  const home = join(workspace, AGY_HOME);
  symlinkSync(other, home);
  expect(() => stageProfileLinks(root, 'fixture', home)).toThrow();
  rmSync(home);
  mkdirSync(home, { mode: 0o700 });
  symlinkSync(other, join(home, '.gemini'));
  expect(() => stageProfileLinks(root, 'fixture', home)).toThrow();
  expect(existsSync(join(other, 'antigravity-cli'))).toBe(false);
});

it.each([
  'modified',
  'missing',
  'symlink',
  'hardlink',
  'permissions',
  'replaced-marker',
  'open-marker',
])('rejects changed profile metadata (%s)', change => {
  const { root, file, active, stage } = syntheticProfile();
  const other = join(root, AGY_HOME, 'other');
  if (change === 'modified') writeFileSync(file, 'new content');
  if (change === 'missing') rmSync(file);
  if (change === 'symlink') {
    renameSync(file, other);
    symlinkSync(other, file);
  }
  if (change === 'hardlink') linkSync(file, other);
  if (change === 'permissions') chmodSync(file, 0o644);
  if (change === 'open-marker') chmodSync(active, 0o644);
  if (change === 'replaced-marker') {
    renameSync(active, join(root, 'old'));
    symlinkSync(join(root, 'old'), active);
  }
  expect(() => stage()).toThrow();
});

it.skipIf(process.platform !== 'darwin')(
  '[os-agent] denies profile mutation, sibling and previous reads, subprocesses and replacement under Seatbelt',
  () => {
    expect(() => requireProfileExecutable('/bin/bash')).toThrow();
    const { active, file, stage } = syntheticProfile();
    const first = stage();
    const previous = join(first.workspace, 'previous');
    writeFileSync(previous, 'first\n');
    const { workspace, files, env, link } = stage();
    function run(script: string, withAccess = true) {
      const command = isolatedAgyCommand(
        '/bin/bash',
        ['-c', script, 'fixture', link, active, previous],
        workspace,
        {
          profileFiles: withAccess ? files : [],
          probe: true,
          temporaryLogin: true,
        },
      );
      return spawnSync(command.executable, command.args, {
        env,
        cwd: workspace,
        stdio: 'ignore',
        timeout: 5000,
      }).status;
    }
    expect(run('IFS= read -r line < "$1" && test "$line" = "public fixture"')).toBe(0);
    expect(run('IFS= read -r line < "$1"', false)).not.toBe(0);
    for (const script of [
      'printf changed > "$1"',
      'read -n 1 line < "$2"',
      'read -n 1 line < "$3"',
      '/usr/bin/true; exit $?',
      'exec /usr/bin/true',
    ]) {
      const status = run(script);
      expect(status).not.toBeNull();
      expect(status).not.toBe(0);
    }
    expect(readFileSync(file, 'utf8')).toBe('public fixture\n');
  },
);
