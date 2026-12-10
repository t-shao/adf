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

function buildCandidateRunner(name = 'candidate-runner', extraFlags = []) {
  const result = spawnSync(
    process.env.CXX ?? 'c++',
    ['-O2', '-std=c++17', ...extraFlags, 'native/candidate-runner.cpp', '-o', `dist/${name}`],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function buildPassthrough() {
  const result = spawnSync(
    process.env.CXX ?? 'c++',
    ['-O2', '-std=c++17', 'native/candidate-passthrough.cpp', '-o', 'dist/candidate-passthrough'],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

if (process.platform === 'darwin' || process.platform === 'linux') {
  mkdirSync('dist', { recursive: true });
  build('file-lock');
  buildCandidateRunner();
  buildPassthrough();
  if (process.platform === 'linux') {
    buildCandidateRunner('candidate-landlock', ['-DADF_LANDLOCK_INNER']);
  }
  mkdirSync('dist/execution', { recursive: true });
  copyFileSync('src/execution/supervisor-worker.mjs', 'dist/execution/supervisor-worker.mjs');
  if (process.platform === 'darwin') {
    build('opened-path');
  }
} else {
  throw new Error('Runtime requires macOS or Linux');
}
