import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (process.platform === 'darwin') {
  mkdirSync('dist', { recursive: true });
  const include = join(dirname(process.execPath), '..', 'include', 'node');
  const result = spawnSync('/usr/bin/clang++', [
    '-O2', '-shared', '-undefined', 'dynamic_lookup', '-I', include,
    'native/opened-path.cpp', '-o', 'dist/opened-path.node',
  ], { stdio: 'inherit' });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
