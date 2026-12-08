import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

function build(name) {
  const include = join(dirname(process.execPath), '..', 'include', 'node');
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

function buildCandidateRunner() {
  const result = spawnSync(
    process.env.CXX ?? 'c++',
    ['-O2', '-std=c++17', 'native/candidate-runner.cpp', '-o', 'dist/candidate-runner'],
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
  mkdirSync('dist/execution', { recursive: true });
  copyFileSync('src/execution/supervisor-worker.mjs', 'dist/execution/supervisor-worker.mjs');
  if (process.platform === 'darwin') {
    build('opened-path');
  }
} else {
  throw new Error('Runtime requires macOS or Linux');
}
