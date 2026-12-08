import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import type { Pin } from './sqlite-store.js';

const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const keyPattern = /^[0-9a-f]{64}$/;
const refPattern = /^refs\/adf\/pins\/[0-9a-f]{64}$/;

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function gitPinRef(runId: string, attemptId: string | null, port: string): string {
  return `refs/adf/pins/${sha256(canonicalJson([runId, attemptId ?? 'entry', port]))}`;
}

function git(args: readonly string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export class GitStore {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = join(dataDir, 'git-repos');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (realpathSync(this.root) !== this.root) {
      throw new RpcFault('path_access_denied');
    }
  }

  repositoryKey(repoId: string): string {
    return sha256(repoId);
  }

  repositoryPath(repoKey: string): string {
    if (!keyPattern.test(repoKey)) {
      throw new RpcFault('invalid_params', 'Invalid repository key');
    }
    const path = join(this.root, `${repoKey}.git`);
    if (existsSync(path) && realpathSync(path) !== path) {
      throw new RpcFault('path_access_denied');
    }
    return path;
  }

  validateSourceCommit(source: string, commit: string): void {
    if (!oidPattern.test(commit)) {
      throw new RpcFault('validation_failed', 'Invalid Git commit');
    }
    if (git(['--no-optional-locks', '-C', source, 'cat-file', '-t', commit]) !== 'commit') {
      throw new RpcFault('validation_failed', 'Git object is not a commit');
    }
  }

  discardEntry(repoId: string, runId: string, port: string): void {
    const repo = this.repositoryPath(this.repositoryKey(repoId));
    if (!existsSync(repo)) {
      return;
    }
    const ref = gitPinRef(runId, null, port);
    let current: string;
    try {
      current = git(['--git-dir', repo, 'rev-parse', '--verify', ref]);
    } catch {
      return;
    }
    git(['--git-dir', repo, 'update-ref', '-d', ref, current]);
  }

  importPin(
    source: string,
    repoId: string,
    commit: string,
    runId: string,
    attemptId: string | null,
    port: string,
  ): Pin {
    if (!oidPattern.test(commit)) {
      throw new RpcFault('validation_failed', 'Invalid Git commit');
    }
    const repoKey = this.repositoryKey(repoId);
    const repo = this.repositoryPath(repoKey);
    const ref = gitPinRef(runId, attemptId, port);
    if (!existsSync(repo)) {
      git(['init', '--bare', `--object-format=${commit.length === 40 ? 'sha1' : 'sha256'}`, repo]);
    }
    git(['--git-dir', repo, 'check-ref-format', ref]);
    let old: string | undefined;
    try {
      old = git(['--git-dir', repo, 'rev-parse', '--verify', ref]);
    } catch {
      // A first publication must use compare-and-swap against a missing ref.
    }
    if (old !== undefined && old !== commit) {
      throw new RpcFault('validation_failed', 'Immutable Git pin already exists');
    }
    if (old === undefined) {
      git([
        '--git-dir',
        repo,
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--',
        realpathSync(source),
        commit,
      ]);
      git(['--git-dir', repo, 'cat-file', '-e', `${commit}^{commit}`]);
      git(['--git-dir', repo, 'update-ref', ref, commit, '0'.repeat(commit.length)]);
    }
    const objectRef = `${repoKey}:${ref}:${commit}`;
    this.verifyPin(objectRef);
    return { ownerKind: 'git_ref', ownerId: runId, objectKind: 'git_ref', objectRef };
  }

  verifyPin(objectRef: string): void {
    const [repoKey, ref, commit, extra] = objectRef.split(':');
    if (
      !repoKey ||
      !ref ||
      !commit ||
      extra !== undefined ||
      !refPattern.test(ref) ||
      !oidPattern.test(commit)
    ) {
      throw new RpcFault('validation_failed', 'Invalid managed Git pin');
    }
    const repo = this.repositoryPath(repoKey);
    if (git(['--git-dir', repo, 'rev-parse', '--verify', ref]) !== commit) {
      throw new RpcFault('validation_failed', 'Git pin mismatch');
    }
    git(['--git-dir', repo, 'cat-file', '-e', `${commit}^{commit}`]);
  }

  checkout(objectRef: string, destination: string): void {
    this.verifyPin(objectRef);
    const [repoKey, ref, commit] = objectRef.split(':');
    git(['clone', '--no-local', '--no-checkout', '--', this.repositoryPath(repoKey!), destination]);
    git(['-C', destination, 'fetch', '--no-tags', '--', this.repositoryPath(repoKey!), ref!]);
    git(['-C', destination, 'checkout', '--detach', commit!]);
    git(['-C', destination, 'remote', 'remove', 'origin']);
  }
}
