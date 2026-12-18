import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { codexIsolationPolicy } from '../../packages/runtime/dist/execution/codex-toolchain.js';
import {
  isolatedAgentCommand,
  unisolatedSelection,
} from '../../packages/runtime/dist/execution/isolation.js';

export function codexLoginHome(home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (!isAbsolute(home)) throw new Error('Codex login requires an absolute CODEX_HOME');
  const directory = realpathSync(home);
  const auth = lstatSync(join(directory, 'auth.json'));
  if (!auth.isFile() || auth.uid !== process.getuid() || (auth.mode & 0o077) !== 0) {
    throw new Error('Codex login requires an owner-only auth.json');
  }
  return directory;
}

function withIsolatedLogin(executable, home, action) {
  if (unisolatedSelection() !== undefined) {
    throw new Error('GEPA Codex login requires OS-isolated Agent execution');
  }
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'adf-gepa-codex-')));
  try {
    const staged = join(workspace, 'login');
    mkdirSync(staged, { mode: 0o700 });
    const auth = join(staged, 'auth.json');
    copyFileSync(join(home, 'auth.json'), auth);
    chmodSync(auth, 0o600);
    const commandFor = (args, probe = false) => isolatedAgentCommand({
      ...codexIsolationPolicy(executable, args, workspace, undefined, probe),
      protectedPrefixes: [],
      privateReadRoots: [join(home, 'auth.json')],
    });
    const options = {
      cwd: workspace,
      env: {
        HOME: workspace,
        CODEX_HOME: staged,
        TMPDIR: workspace,
        XDG_CONFIG_HOME: workspace,
        PATH: '/usr/bin:/bin:/opt/homebrew/bin',
        LANG: 'C.UTF-8',
      },
    };
    const run = (args, probeOptions, probe = false) => {
      const command = commandFor(args, probe);
      return spawnSync(command.executable, command.args, {
        ...options, encoding: 'utf8', maxBuffer: 16 * 1024, killSignal: 'SIGKILL', ...probeOptions,
      });
    };
    const runReflection = (args, input) => new Promise((resolve, reject) => {
      const command = commandFor(args);
      const child = spawn(command.executable, command.args, {
        ...options, stdio: ['pipe', 'ignore', 'ignore'],
      });
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, 120_000);
      child.stdin.on('error', () => { /* A closed stdin is checked by the child exit. */ });
      child.once('error', () => {
        clearTimeout(deadline);
        reject(new Error('Codex reflection failed'));
      });
      child.once('close', code => {
        clearTimeout(deadline);
        if (timedOut) reject(Object.assign(new Error('Codex reflection timed out'), { code: 'ETIMEDOUT' }));
        else if (code !== 0) reject(new Error('Codex reflection failed'));
        else resolve();
      });
      child.stdin.end(input);
    });
    const result = action(run, workspace, runReflection);
    if (result instanceof Promise)
      return result.finally(() => rmSync(workspace, { recursive: true, force: true }));
    rmSync(workspace, { recursive: true, force: true });
    return result;
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
}

export function checkCodexLogin(executable, home) {
  const probe = withIsolatedLogin(executable, home, run =>
    run(
      ['-c', 'cli_auth_credentials_store="file"', 'login', 'status'],
      { timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] },
      true,
    ),
  );
  return probe.status === 0 && /logged in using chatgpt/i.test(probe.stdout + probe.stderr);
}

export function reflectWithCodex(executable, home, model, input) {
  return withIsolatedLogin(executable, home, async (_run, workspace, runReflection) => {
    const output = join(workspace, 'reflection.txt');
    const prompt =
      typeof input === 'string'
        ? input
        : `Follow these ordered GEPA messages and return the requested text.\n${JSON.stringify(input)}`;
    await runReflection(
      [
        '-a',
        'never',
        'exec',
        '--skip-git-repo-check',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '--disable',
        'shell_tool',
        '--disable',
        'plugins',
        '--disable',
        'apps',
        '--disable',
        'multi_agent',
        '-c',
        'web_search="disabled"',
        '-s',
        'read-only',
        '-m',
        model,
        '-o',
        output,
        '-',
      ],
      prompt,
    );
    const response = lstatSync(output, { throwIfNoEntry: false });
    if (!response?.isFile()) throw new Error('Codex reflection produced no response file');
    if (response.size > 16_384) throw new Error('Codex reflection exceeded 16 KiB');
    return readFileSync(output, 'utf8');
  });
}
