import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { hostToolProbeEnvironment, resolveHostTool } from '../execution/host-tools.js';

/** Read local objects only. Never check out a tree, run filters or resolve a moving branch. */
export function* gitFiles(
  root: string,
  commit: string,
  path: string,
  maxFiles: number,
  limit: number,
) {
  const git = resolveHostTool('git');
  function run(args: string[], maxBuffer = 4 * 1024 * 1024) {
    return execFileSync(
      git,
      ['--no-replace-objects', '--literal-pathspecs', '--no-pager', ...args],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...hostToolProbeEnvironment(),
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
        timeout: 10000,
        maxBuffer,
      },
    );
  }
  if (
    realpathSync(root) !== root ||
    run(['rev-parse', '--show-toplevel']).toString().trimEnd() !== root ||
    run(['cat-file', '-t', commit]).toString().trim() !== 'commit'
  )
    throw new Error('Expected an owner repository and fixed commit');
  const tree = run(['ls-tree', '-r', '-z', '-l', commit, '--', path]);
  const entries = new TextDecoder('utf-8', { fatal: true })
    .decode(tree)
    .split('\0')
    .filter(Boolean);
  if (entries.length > maxFiles) throw new Error('Too many files');
  let remaining = limit;
  for (const row of entries) {
    const match = /^100(?:644|755) blob ([0-9a-f]+) +([0-9]+)\t(.+)$/.exec(row);
    if (!match) throw new Error('Unsupported Git entry');
    const [, objectId, rawSize, file] = match;
    const size = Number(rawSize);
    if (!file || !objectId || !Number.isSafeInteger(size) || size > remaining)
      throw new Error('Invalid Git file');
    if (path !== '.' && file !== path && !file.startsWith(`${path}/`))
      throw new Error('Unexpected Git path');
    const bytes = run(['cat-file', 'blob', objectId], size + 1);
    if (bytes.length !== size) throw new Error('Git file changed');
    remaining -= size;
    yield { path: path === '.' ? file : file.slice(path.length + 1), bytes };
  }
}
