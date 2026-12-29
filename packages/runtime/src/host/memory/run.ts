import {
  type ArtifactRef,
  type Binding,
  canonicalJson,
  computeCanonicalDigest as digest,
  type ExecStepNode,
} from '@adf/kernel';
import { memoryPointer, memoryPort } from '../../plugins/agent-memory.js';
import type { BlobStore } from '../../storage/blob-store.js';
import type { WorkerStep } from '../../worker/worker-port.js';
import { approvedMemory, memoryDeclaration } from '../agent-inputs.js';
import type { MemoryObservation, RunFeedback } from '../feedback/evidence.js';
import type { ArchiveSelection, RegisteredReplay } from '../feedback/materials.js';
import { evaluationGrants, fields, isDigest, memoryName, sourceGrant } from '../feedback/scope.js';
import {
  catalog,
  type MemorySnapshot,
  type RecallEvent,
  recallSession,
  recallTargets,
  type SnapshotScope,
} from './catalog.js';
import { describe } from './events.js';
import { type MemoryPolicy, memoryPolicy } from './policy.js';

export interface MemoryRunRequest {
  /** Globally unique in the project, persisted by the owner before dispatch. */
  readonly runId: string;
  readonly contractDigest?: string;
  readonly workflow: string;
  readonly roles: Readonly<Record<string, ExecStepNode>>;
  readonly taskDigest?: string;
  /** Entry bytes for excluding seen development inputs, never part of Recall. */
  readonly sourceDigest?: string;
  /** Development exposure only. Never included in the snapshot or Recall. */
  readonly evalSpecDigests?: readonly string[];
}

export interface MemoryManifest {
  readonly version: 'adf.memory-run/v1';
  readonly runId: string;
  readonly contractDigest?: string;
  readonly binding: string;
  readonly snapshots: Readonly<Record<string, string>>;
}

export function scopes(
  request: MemoryRunRequest,
  owner: MemoryPolicy,
): Record<string, SnapshotScope> {
  const policy = memoryPolicy(owner);
  const { project, limits } = policy;
  const { workflow, runId, roles, taskDigest, contractDigest } = request;
  if (
    (request.evalSpecDigests !== undefined &&
      (!Array.isArray(request.evalSpecDigests) || !request.evalSpecDigests.every(isDigest))) ||
    !memoryName(workflow) ||
    (contractDigest !== undefined && !isDigest(contractDigest)) ||
    (request.sourceDigest !== undefined && (!isDigest(request.sourceDigest) || !taskDigest)) ||
    !memoryName(runId) ||
    (taskDigest !== undefined && !isDigest(taskDigest))
  )
    throw new Error('Invalid memory run');
  const targets = Object.entries(roles).filter(([, node]) => node.config.memory !== undefined);
  if (!targets.length) throw new Error('Missing memory targets');
  return Object.fromEntries(
    targets.map(([role, node]) => {
      if (!memoryName(role)) throw new Error('Invalid agent role');
      const declaration = approvedMemory(node, policy, workflow, role);
      const preview =
        declaration.sources && sourceGrant(policy, workflow, role)?.includeCounterexample;
      return [
        role,
        {
          project,
          workflow,
          role,
          limits,
          ...declaration,
          ...(contractDigest && { contractDigest }),
          ...(preview && { includeCounterexample: true as const }),
          ...evaluationGrants(policy, workflow, role),
          ...(taskDigest === undefined ? {} : { taskDigest }),
        },
      ];
    }),
  );
}

function snapshotDeclaration({ topics, sources }: SnapshotScope) {
  return { topics, ...(sources && { sources }) };
}

interface Observation {
  observation: MemoryObservation;
  selection?: ArchiveSelection;
  replay?: RegisteredReplay;
}

type Writer =
  | ((observation: MemoryObservation, selection?: ArchiveSelection) => Promise<string>)
  | { batch: (entries: readonly Observation[]) => Promise<unknown> };

/** Closed set of references. Restoring and serving Recall never open a provider or project ledger. */
export class MemoryRun {
  private readonly snapshots = new Map<string, MemorySnapshot>();
  private readonly pinned: MemoryManifest;

  constructor(
    owner: MemoryPolicy,
    request: MemoryRunRequest,
    manifest: MemoryManifest,
    private readonly blobs: BlobStore,
    private readonly writer?: Writer,
  ) {
    const expected = scopes(request, owner);
    if (
      manifest?.version !== 'adf.memory-run/v1' ||
      manifest.runId !== request.runId ||
      manifest.contractDigest !== request.contractDigest ||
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
      if (snapshot.materials) recallTargets(snapshot);
      this.snapshots.set(role, snapshot);
    }
  }

  get manifest() {
    return structuredClone(this.pinned);
  }

  get readOnly() {
    return !this.writer;
  }

  materialPorts(role: string): readonly string[] {
    return [...(this.snapshot(role).scope.sources ?? [])];
  }

  evaluationPolicy(role: string) {
    const { context, strategyMetrics } = this.snapshot(role).scope;
    return structuredClone({ context, strategyMetrics });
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
      ...memoryPointer(role, this.pinned.snapshots[role]!),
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
      digest(
        memoryDeclaration(request.node, snapshot.scope.topics, snapshot.scope.sources ?? []),
      ) !== digest(snapshotDeclaration(snapshot.scope))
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
      ...(snapshot.materials && { materials: snapshot.materials }),
    });
  }

  authorize(role: string, bindings: readonly Binding[], declaration: unknown) {
    const snapshot = this.snapshot(role);
    const bound = bindings.filter(binding => binding.consumerPort === memoryPort);
    if (
      bound.length !== 1 ||
      digest(bound[0]!.ref) !== digest(this.ref(role)) ||
      digest(declaration) !== digest(snapshotDeclaration(snapshot.scope))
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

  async observe(role: string, feedback: RunFeedback, trial?: ArchiveSelection) {
    if (!this.writer || !this.snapshots.has(role)) return;
    await this.observeBatch([{ role, feedback, ...(trial && { selection: trial }) }]);
  }

  async observeBatch(
    entries: readonly {
      role: string;
      feedback: RunFeedback;
      selection?: ArchiveSelection;
      replay?: RegisteredReplay;
    }[],
  ) {
    if (!this.writer || !entries.length) return;
    const observations = entries.map(({ role, feedback, selection, replay }) => ({
      ...this.prepareObservation(role, feedback, selection),
      ...(replay && { replay }),
    }));
    if (typeof this.writer !== 'function') {
      await this.writer.batch(observations);
      return;
    }
    if (observations.length !== 1) throw new Error('Memory writer requires batch support');
    const { observation, selection } = observations[0]!;
    await this.writer(observation, selection);
  }

  private prepareObservation(
    role: string,
    feedback: RunFeedback,
    trial?: ArchiveSelection,
  ): Observation {
    if (
      !fields(feedback, [
        'attemptId',
        'trial',
        'upstream',
        'reportDigest',
        'summary',
        'fact',
        'evalSpecDigest',
        'implementation',
        'context',
      ])
    ) {
      throw new Error('Feedback must inherit the frozen memory scope');
    }
    const { workflow, topics, taskDigest, sources, contractDigest } = this.snapshot(role).scope;
    const selected =
      trial &&
      sources &&
      Object.fromEntries(Object.entries(trial.sources).filter(([port]) => sources.includes(port)));
    const selection =
      trial && selected && Object.keys(selected).length
        ? { ...trial, sources: selected }
        : undefined;
    if (selection && !selection.archive.belongsTo(this.blobs))
      throw new Error('Memory sources must belong to this run');
    return {
      observation: {
        ...feedback,
        partition: 'development',
        workflow,
        role,
        topics,
        runId: this.pinned.runId,
        ...(feedback.attemptId && { manifestDigest: digest(this.pinned) }),
        ...(contractDigest && { contractDigest }),
        ...(taskDigest === undefined ? {} : { taskDigest }),
      },
      ...(selection && { selection }),
    };
  }
}
