import {
  type ArtifactRef,
  type Binding,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import { memoryPort } from '../../plugins/agent-memory.js';
import type { BlobStore } from '../../storage/blob-store.js';
import type { WorkerStep } from '../../worker/worker-port.js';
import { declaredTopics } from '../agent-inputs.js';
import type { MemoryObservation, RunFeedback } from '../feedback/evidence.js';
import { fields, isDigest, memoryName } from '../feedback/scope.js';
import {
  catalog,
  type MemorySnapshot,
  type RecallEvent,
  recallSession,
  type SnapshotScope,
} from './catalog.js';
import { describe } from './events.js';
import { type MemoryPolicy, memoryPolicy } from './policy.js';

export interface MemoryRunRequest {
  /** Globally unique in the project, persisted by the owner before dispatch. */
  readonly runId: string;
  readonly workflow: string;
  readonly roles: Readonly<Record<string, ExecStepNode>>;
  readonly taskDigest?: string;
}

export interface MemoryManifest {
  readonly version: 'adf.memory-run/v1';
  readonly runId: string;
  readonly binding: string;
  readonly snapshots: Readonly<Record<string, string>>;
}

export function scopes(
  request: MemoryRunRequest,
  owner: MemoryPolicy,
): Record<string, SnapshotScope> {
  const { project, limits, topics, strategyMetrics } = memoryPolicy(owner);
  const { workflow, runId, roles, taskDigest } = request;
  if (
    !memoryName(workflow) ||
    !memoryName(runId) ||
    (taskDigest !== undefined && !isDigest(taskDigest))
  )
    throw new Error('Invalid memory run');
  const targets = Object.entries(roles).filter(([, node]) => node.config.memory !== undefined);
  if (!targets.length) throw new Error('Missing memory targets');
  return Object.fromEntries(
    targets.map(([role, node]) => {
      if (!memoryName(role)) throw new Error('Invalid agent role');
      return [
        role,
        {
          project,
          workflow,
          role,
          limits,
          topics: declaredTopics(node, topics),
          ...(strategyMetrics && workflow === 'compiler-opt' && role === 'generate'
            ? { strategyMetrics }
            : {}),
          ...(taskDigest === undefined ? {} : { taskDigest }),
        },
      ];
    }),
  );
}

type Writer = (observation: MemoryObservation) => Promise<string>;

/** Closed set of references. Restoring and serving Recall never open a provider or project ledger. */
export class MemoryRun {
  private readonly snapshots = new Map<string, MemorySnapshot>();
  private readonly pinned: MemoryManifest;

  constructor(
    owner: MemoryPolicy,
    request: MemoryRunRequest,
    manifest: MemoryManifest,
    blobs: BlobStore,
    private readonly writer?: Writer,
  ) {
    const expected = scopes(request, owner);
    if (
      manifest?.version !== 'adf.memory-run/v1' ||
      manifest.runId !== request.runId ||
      manifest.binding !== digest(expected) ||
      canonicalJson(Object.keys(manifest.snapshots).sort()) !==
        canonicalJson(Object.keys(expected).sort())
    ) {
      throw new Error('Invalid memory manifest');
    }
    this.pinned = structuredClone(manifest);
    for (const [role, identity] of Object.entries(manifest.snapshots)) {
      const snapshot: MemorySnapshot = JSON.parse(blobs.read(identity, 2 * 1024 * 1024).toString());
      if (
        snapshot.version !== 'adf.memory-catalog/v1' ||
        digest(snapshot.scope) !== digest(expected[role]) ||
        snapshot.entries.length > snapshot.scope.limits.entries ||
        Buffer.byteLength(catalog(snapshot)) > snapshot.scope.limits.catalogBytes
      ) {
        throw new Error('Memory snapshot mismatch');
      }
      this.snapshots.set(role, snapshot);
    }
  }

  get manifest() {
    return structuredClone(this.pinned);
  }

  get readOnly() {
    return !this.writer;
  }

  get strategyMetrics() {
    return this.snapshots.get('generate')?.scope.strategyMetrics?.slice() ?? [];
  }

  status() {
    return Object.fromEntries(
      [...this.snapshots].map(([role, snapshot]) => [
        role,
        {
          digest: this.pinned.snapshots[role],
          ...describe(snapshot),
        },
      ]),
    );
  }

  private snapshot(role: string) {
    const snapshot = this.snapshots.get(role);
    if (!snapshot) throw new Error('Unauthorized memory role');
    return snapshot;
  }

  private ref(role: string): ArtifactRef {
    this.snapshot(role);
    return {
      id: `adf-memory-${role}`,
      version: 1,
      digest: this.pinned.snapshots[role]!,
      kind: 'json',
      producerAttemptId: null,
      parents: [],
    };
  }

  bind(request: WorkerStep): WorkerStep {
    if (request.node.config.memory === undefined) {
      if (this.snapshots.has(request.role)) throw new Error('Missing memory declaration');
      return request;
    }
    const snapshot = this.snapshot(request.role);
    if (
      Object.hasOwn(request.inputs, memoryPort) ||
      digest(declaredTopics(request.node, snapshot.scope.topics)) !== digest(snapshot.scope.topics)
    ) {
      throw new Error('Unexpected memory binding');
    }
    return { ...request, inputs: { ...request.inputs, [memoryPort]: this.ref(request.role) } };
  }

  assertOutput(role: string, output: ArtifactRef) {
    if (!this.snapshots.has(role)) return;
    const expected = this.ref(role);
    const inputs = output.parents.filter(parent => parent.id === expected.id);
    if (
      inputs.length !== 1 ||
      inputs[0]!.version !== expected.version ||
      inputs[0]!.digest !== expected.digest
    ) {
      throw new Error('Agent output does not reference the approved memory input');
    }
  }

  /** The reviewer sees the complete set of details reachable through the tool. */
  preview(role: string) {
    const snapshot = this.snapshot(role);
    return canonicalJson({
      digest: this.pinned.snapshots[role],
      catalog: catalog(snapshot),
      limits: { ...snapshot.scope.limits },
      entries: snapshot.entries,
    });
  }

  authorize(role: string, bindings: readonly Binding[], declaration: unknown) {
    const snapshot = this.snapshot(role);
    const bound = bindings.filter(binding => binding.consumerPort === memoryPort);
    if (
      bound.length !== 1 ||
      digest(bound[0]!.ref) !== digest(this.ref(role)) ||
      digest(declaration) !== digest({ topics: snapshot.scope.topics })
    ) {
      throw new Error('Unapproved memory snapshot');
    }
    return {
      catalog: catalog(snapshot),
      digest: this.pinned.snapshots[role]!,
      limits: { ...snapshot.scope.limits },
    };
  }

  session(role: string, audit: (event: RecallEvent) => void) {
    return recallSession(this.snapshot(role), audit);
  }

  async observe(role: string, feedback: RunFeedback) {
    if (!this.writer || !this.snapshots.has(role)) return;
    if (
      !fields(feedback, [
        'attemptId',
        'reportDigest',
        'summary',
        'fact',
        'evalSpecDigest',
        'implementation',
      ])
    ) {
      throw new Error('Feedback must inherit the frozen memory scope');
    }
    const { workflow, topics, taskDigest } = this.snapshot(role).scope;
    await this.writer({
      ...feedback,
      partition: 'development',
      workflow,
      role,
      topics,
      runId: this.pinned.runId,
      ...(taskDigest === undefined ? {} : { taskDigest }),
    });
  }
}
