import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest,
  type KernelEvent,
} from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { eventArtifacts } from './event-artifacts.js';

import { GitStore, gitPinRef } from './git-store.js';
import type { Pin, SqliteStore } from './sqlite-store.js';

export class RuntimeAssets {
  readonly git: GitStore;
  private readonly sources: Readonly<Record<string, string>>;
  private readonly prepared = new Map<string, Pin>();

  constructor(
    dataDir: string,
    private readonly store: SqliteStore,
    sources: Readonly<Record<string, string>> = {},
  ) {
    this.git = new GitStore(dataDir);
    this.sources = Object.fromEntries(
      Object.entries(sources).map(([id, path]) => [id, realpathSync(path)]),
    );
  }

  private key(ref: ArtifactRef): string {
    return canonicalJson([ref.id, ref.version, ref.gitRef?.repoId, ref.gitRef?.headCommit]);
  }

  validateEntry(ref: ArtifactRef): void {
    if (!ref.gitRef || !Object.hasOwn(this.sources, ref.gitRef.repoId)) {
      throw new RpcFault('validation_failed', 'Git source is not configured');
    }
    const source = this.sources[ref.gitRef.repoId]!;
    this.git.validateSourceCommit(source, ref.gitRef.headCommit);
    this.git.validateSourceCommit(source, ref.gitRef.baseCommit);
  }

  discardUncommittedEntry(runId: string, port: string, ref: ArtifactRef): void {
    if (this.store.hasRun(runId) || !ref.gitRef) {
      throw new Error('Cannot discard a committed Git pin');
    }
    this.git.discardEntry(ref.gitRef.repoId, runId, port);
    this.prepared.delete(this.key(ref));
  }

  importEntry(runId: string, port: string, ref: ArtifactRef): Pin {
    if (!ref.gitRef || !Object.hasOwn(this.sources, ref.gitRef.repoId)) {
      throw new RpcFault('validation_failed', 'Git source is not configured');
    }
    const pin = this.git.importPin(
      this.sources[ref.gitRef.repoId]!,
      ref.gitRef.repoId,
      ref.gitRef.headCommit,
      runId,
      null,
      port,
    );
    this.prepared.set(this.key(ref), pin);
    return pin;
  }

  pin(ref: ArtifactRef): Pin {
    if (!ref.gitRef || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref.gitRef.headCommit)) {
      throw new RpcFault('validation_failed', 'Missing Git metadata');
    }
    const existing = this.prepared.get(this.key(ref));
    if (existing) {
      this.git.verifyPin(existing.objectRef);
      return existing;
    }
    const objectRef = this.store.gitPin(
      this.git.repositoryKey(ref.gitRef.repoId),
      ref.gitRef.headCommit,
    );
    if (!objectRef) {
      throw new RpcFault('validation_failed', 'Commit not pinned');
    }
    this.git.verifyPin(objectRef);
    return { ownerKind: 'git_ref', ownerId: ref.id, objectKind: 'git_ref', objectRef };
  }

  checkout(ref: ArtifactRef, destination: string): string {
    this.git.checkout(this.pin(ref).objectRef, destination);
    return destination;
  }

  snapshot(
    runId: string,
    attemptId: string,
    port: string,
    repoId: string,
    path: string,
    baseCommit?: string,
  ): ArtifactRef {
    const repoKey = this.git.repositoryKey(repoId);
    if (
      (!Object.hasOwn(this.sources, repoId) && !this.store.hasGitRepoPin(repoKey)) ||
      !existsSync(path)
    ) {
      throw new RpcFault('validation_failed', 'Unknown repository');
    }
    const git = (...args: string[]) =>
      execFileSync('/usr/bin/git', ['--no-optional-locks', '-C', path, ...args], {
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_OPTIONAL_LOCKS: '0',
        },
      }).trim();
    const realPath = realpathSync(path);
    const gitDir = realpathSync(resolve(realPath, git('rev-parse', '--git-dir')));
    const gitCommonDir = realpathSync(resolve(realPath, git('rev-parse', '--git-common-dir')));
    if (
      realpathSync(git('rev-parse', '--show-toplevel')) !== realPath ||
      gitDir !== gitCommonDir ||
      git('status', '--porcelain')
    ) {
      throw new RpcFault(
        'validation_failed',
        'Snapshot requires a clean, committed independent checkout',
      );
    }
    const headCommit = git('rev-parse', 'HEAD');
    const gitRef = { repoId, baseCommit: baseCommit ?? headCommit, headCommit };
    const ref: ArtifactRef = {
      id: `artifact-${computeCanonicalDigest([runId, attemptId, port])}`,
      version: 1,
      digest: computeCanonicalDigest(gitRef),
      kind: 'git-ref',
      producerAttemptId: attemptId,
      parents: [],
      gitRef,
    };
    this.prepared.set(
      this.key(ref),
      this.git.importPin(path, repoId, headCommit, runId, attemptId, port),
    );
    return ref;
  }

  recoverOutputPins(
    runId: string,
    attemptId: string,
    outputs: Readonly<Record<string, ArtifactRef>>,
  ): void {
    for (const [port, ref] of Object.entries(outputs)) {
      if (ref.kind !== 'git-ref' || !ref.gitRef) {
        continue;
      }
      const objectRef = `${this.git.repositoryKey(ref.gitRef.repoId)}:${gitPinRef(runId, attemptId, port)}:${ref.gitRef.headCommit}`;
      this.git.verifyPin(objectRef);
      this.prepared.set(this.key(ref), {
        ownerKind: 'git_ref',
        ownerId: runId,
        objectKind: 'git_ref',
        objectRef,
      });
    }
  }

  eventPins(runId: string, events: readonly KernelEvent[]): Pin[] {
    const pins = new Map<string, Pin>();
    for (const event of events) {
      if (
        event.kind === 'RunInitialized' ||
        event.kind === 'RunInitializedLangGraphV1' ||
        event.kind === 'RunInitializedLangGraphBridgeV1' ||
        event.kind === 'RunInitializedLangGraphCallV1' ||
        event.kind === 'RunInitializedLangGraphLoopV1' ||
        event.kind === 'RunInitializedLangGraphForkV1' ||
        event.kind === 'RunInitializedLangGraphAttributedLoopV1' ||
        event.kind === 'RunInitializedLangGraphScoredForkV1'
      ) {
        for (const [port, ref] of Object.entries(event.baseline.entryArtifacts)) {
          if (ref.kind !== 'git-ref' || !ref.gitRef) {
            continue;
          }
          if (!event.baseline.forkOrigin) {
            const objectRef = `${this.git.repositoryKey(ref.gitRef.repoId)}:${gitPinRef(runId, null, port)}:${ref.gitRef.headCommit}`;
            this.git.verifyPin(objectRef);
            pins.set(objectRef, {
              ownerKind: 'git_ref',
              ownerId: runId,
              objectKind: 'git_ref',
              objectRef,
            });
          }
        }
      }
      if (event.kind === 'AttemptTransitioned' && event.nextStatus === 'succeeded') {
        this.recoverOutputPins(runId, event.attemptId, event.outputs);
      }
      for (const ref of eventArtifacts(event)) {
        if (ref.kind === 'git-ref') {
          const pin = this.pin(ref);
          pins.set(pin.objectRef, { ...pin, ownerId: runId });
        }
      }
    }
    return [...pins.values()];
  }
}
