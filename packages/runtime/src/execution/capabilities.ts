import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  type ArtifactRef,
  type Binding,
  computeCanonicalDigest,
  type RunFactsProjection,
} from '@adf/kernel';
import type {
  ExecutionCapabilities,
  ManagedProcessResult,
  ManagedProcessSpec,
} from '@adf/plugin-sdk';
import type { BlobStore } from '../storage/blob-store.js';
import { within } from '../storage/paths.js';
import { verifyEvalManifest } from './eval-manifest.js';
import type { Workspace } from './workspace.js';

export function workspaceFile(workspace: string, name: string, mkdir = false): string {
  if (
    !name ||
    isAbsolute(name) ||
    name.split(/[\\/]/).includes('..') ||
    name.split('/').some(part => part.startsWith('.adf-'))
  ) {
    throw new Error('Unsafe workspace path');
  }
  const path = resolve(workspace, name);
  if (!within(workspace, path) || path === workspace) {
    throw new Error('Unsafe workspace path');
  }
  let cursor = workspace;
  for (const part of relative(workspace, dirname(path)).split('/').filter(Boolean)) {
    cursor = join(cursor, part);
    if (!existsSync(cursor) && mkdir) {
      mkdirSync(cursor, { mode: 0o700 });
    }
    if (realpathSync(cursor) !== cursor) {
      throw new Error('Workspace symlink denied');
    }
  }
  if (existsSync(path) && realpathSync(path) !== path) {
    throw new Error('Workspace symlink denied');
  }
  return path;
}

/** Execution evidence is independent of a graph's runtime state or topology. */
export type ExecutionContext = Pick<
  RunFactsProjection,
  'runId' | 'inheritedAttemptAttributions'
> & {
  readonly baseline: Pick<RunFactsProjection['baseline'], 'runMode' | 'repositories'>;
  readonly attempts: Readonly<
    Record<
      string,
      Pick<
        RunFactsProjection['attempts'][string],
        'createdSeq' | 'status' | 'runner' | 'bindings'
      > & {
        readonly compiledContext?: { readonly envelopeDigest: string };
        readonly inputFiles?: Readonly<Record<string, string>>;
      }
    >
  >;
};

export interface ExecutionAssets {
  materializeInput?(
    bindings: readonly Binding[],
    digest: string,
    dest: string,
    workspace: string,
    inputFiles?: Readonly<Record<string, string>>,
  ): boolean;
  checkout(ref: ArtifactRef, destination: string): string;
  snapshot(
    runId: string,
    attemptId: string,
    port: string,
    repoId: string,
    path: string,
    baseCommit?: string,
  ): ArtifactRef;
}

export function createCapabilities(
  facts: ExecutionContext,
  attemptId: string,
  workspace: Workspace,
  blobs: BlobStore,
  assets: ExecutionAssets,
  abortSignal: AbortSignal,
  runProcess: (spec: ManagedProcessSpec) => Promise<ManagedProcessResult>,
  readonly = false,
): ExecutionCapabilities {
  function writable(): void {
    if (readonly || abortSignal.aborted) {
      throw new Error('Workspace writes are not permitted');
    }
  }
  return {
    runId: facts.runId,
    attemptId,
    runMode: facts.baseline.runMode,
    workspaceDir: workspace.path,
    ...(workspace.managedPath ? { managedWorkspaceDir: workspace.managedPath } : {}),
    abortSignal,
    readBlobBytes: async (digest, maxBytes) => blobs.read(digest, maxBytes),
    readBlobUtf8: async (digest, maxBytes) =>
      new TextDecoder('utf-8', { fatal: true }).decode(blobs.read(digest, maxBytes)),
    materializeBlobToWorkspace: async (digest, dest, options) => {
      writable();
      const path = workspaceFile(workspace.path, dest, true);
      const { bindings = [], inputFiles } = facts.attempts[attemptId] ?? {};
      if (assets.materializeInput?.(bindings, digest, dest, workspace.path, inputFiles))
        return path;
      writeFileSync(path, blobs.read(digest), {
        flag: 'wx',
        mode: options?.readOnly ? 0o400 : 0o600,
      });
      return path;
    },
    putBlobBytes: async bytes => blobs.putBytes(bytes),
    putBlobFromWorkspace: async path =>
      blobs.putWorkspaceFile(workspace.path, workspaceFile(workspace.path, path)),
    runManagedProcess: async spec => {
      writable();
      return runProcess(spec);
    },
    allocateArtifactPointer: (role, digest) => ({
      id: `artifact-${computeCanonicalDigest([facts.runId, attemptId, role])}`,
      version: 1,
      digest,
    }),
    lookupAttemptAttribution: id => {
      const attempt = facts.attempts[id];
      return attempt
        ? {
            runner: attempt.runner,
            ...('compiledContext' in attempt && attempt.compiledContext
              ? { envelopeDigest: attempt.compiledContext.envelopeDigest }
              : {}),
          }
        : facts.inheritedAttemptAttributions?.[id];
    },
    resolveVerifiedEvalManifest: async digest => verifyEvalManifest(blobs, digest),
    materializeGitRef: async (ref, path) => {
      writable();
      return assets.checkout(ref, workspaceFile(workspace.path, path, true));
    },
    publishGitSnapshot: async (repoId, path, port) => {
      const baseCommit =
        facts.attempts[attemptId]?.bindings.find(binding => binding.ref.gitRef?.repoId === repoId)
          ?.ref.gitRef?.baseCommit ??
        Object.values(facts.baseline.repositories ?? {}).find(repo => repo.repoId === repoId)
          ?.baseCommit;
      return assets.snapshot(
        facts.runId,
        attemptId,
        port,
        repoId,
        workspaceFile(workspace.path, path),
        baseCommit,
      );
    },
  };
}
