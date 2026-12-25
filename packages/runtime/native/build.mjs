import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

function build(name) {
  const include = process.env.ADF_NODE_INCLUDE_DIR ?? join(dirname(process.execPath), '..', 'include', 'node');
  if (!existsSync(join(include, 'node_api.h'))) {
    throw new Error('Node headers not found; set ADF_NODE_INCLUDE_DIR to the matching Node include/node directory');
  }
  const platformFlags =
    process.platform === 'darwin' ? ['-undefined', 'dynamic_lookup'] : ['-fPIC'];
  const result = spawnSync(
    process.env.CXX ?? 'c++',
    [
      '-O2',
      '-shared',
      ...platformFlags,
      '-I',
      include,
      `native/${name}.cpp`,
      '-o',
      `dist/${name}.node`,
    ],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function buildExecutable(name, extraFlags = [], source = name) {
  const result = spawnSync(
    process.env.CXX ?? 'c++',
    ['-O2', '-std=c++17', ...extraFlags, `native/${source}.cpp`, '-o', `dist/${name}`],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (process.platform === 'darwin' || process.platform === 'linux') {
  mkdirSync('dist', { recursive: true });
  build('file-lock');
  buildExecutable('candidate-runner');
  buildExecutable('candidate-passthrough');
  if (process.platform === 'linux') {
    buildExecutable('candidate-landlock', ['-DADF_LANDLOCK_INNER'], 'candidate-runner');
    buildExecutable('agent-no-children', ['-pthread']);
  }
  mkdirSync('dist/execution', { recursive: true });
  copyFileSync('src/execution/supervisor-worker.mjs', 'dist/execution/supervisor-worker.mjs');
  if (process.platform === 'darwin') {
    build('opened-path');
  }
} else {
  throw new Error('Runtime requires macOS or Linux');
}
