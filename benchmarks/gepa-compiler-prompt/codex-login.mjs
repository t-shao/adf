import { spawnSync } from 'node:child_process';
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
    const run = (args, options, probe = false) => {
      const command = isolatedAgentCommand({
        ...codexIsolationPolicy(executable, args, workspace, undefined, probe),
        protectedPrefixes: [],
        privateReadRoots: [join(home, 'auth.json')],
      });
      return spawnSync(command.executable, command.args, {
        cwd: workspace,
        env: {
          HOME: workspace,
          CODEX_HOME: staged,
          TMPDIR: workspace,
          XDG_CONFIG_HOME: workspace,
          PATH: '/usr/bin:/bin:/opt/homebrew/bin',
          LANG: 'C.UTF-8',
        },
        encoding: 'utf8',
        maxBuffer: 16 * 1024,
        killSignal: 'SIGKILL',
        ...options,
      });
    };
    return action(run, workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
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
  return withIsolatedLogin(executable, home, (run, workspace) => {
    const output = join(workspace, 'reflection.txt');
    const prompt =
      typeof input === 'string'
        ? input
        : `Follow these ordered GEPA messages and return the requested text.\n${JSON.stringify(input)}`;
    const result = run(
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
      { input: prompt, timeout: 120_000, stdio: ['pipe', 'ignore', 'ignore'] },
    );
    if (result.error?.code === 'ETIMEDOUT') throw new Error('Codex reflection timed out');
    if (result.status !== 0) throw new Error('Codex reflection failed');
    const response = lstatSync(output, { throwIfNoEntry: false });
    if (!response?.isFile()) throw new Error('Codex reflection produced no response file');
    if (response.size > 16_384) throw new Error('Codex reflection exceeded 16 KiB');
    return readFileSync(output, 'utf8');
  });
}
