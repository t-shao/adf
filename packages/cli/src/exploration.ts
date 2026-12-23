import { type ArtifactRef, computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  BlobStore,
  type CompilerSeed,
  type MemoryManifest,
  type RoundEvidence,
  taskArtifact,
} from '@adf/runtime/host';
import type { TaskManifest, TaskProfile } from './task-request.js';
import type { TemplateAssets } from './templates/assets.js';
import { choice, object, positiveInteger, string } from './templates/validation.js';
import type { Descriptor } from './workflow-definition.js';

export const modes = ['artifact', 'state'] as const;
export type ForkMode = (typeof modes)[number];

export interface ForkRequest {
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly round: number;
  readonly mode: ForkMode;
  readonly budget?: { rounds: number };
  readonly guidance?: { role?: string; text: string };
}

export interface Origin {
  readonly runId: string;
  readonly mode: ForkMode;
  readonly round: number;
  readonly checkpoint: string;
  readonly candidate: string;
  readonly verdict: RoundEvidence['verdict'];
  readonly offset: number;
}

export interface ForkPoint {
  readonly workflow: Descriptor;
  readonly task: TaskManifest;
  readonly round: RoundEvidence;
  readonly checkpoint: string;
  readonly seed?: CompilerSeed;
  readonly memory?: MemoryManifest;
}

export function forkRequest(raw: unknown): ForkRequest {
  try {
    const body = object(raw, 'exploration', [
      'idempotencyKey',
      'runId',
      'round',
      'mode',
      'budget',
      'guidance',
    ]);
    const idempotencyKey = string(body.idempotencyKey, 'idempotencyKey');
    const runId = string(body.runId, 'runId');
    if (
      !/^[a-f0-9]{64}$/.test(runId) ||
      idempotencyKey.length > 160 ||
      idempotencyKey.includes('\0')
    )
      throw new Error('Invalid identity');
    const mode = choice(body.mode, 'mode', modes);
    const round = positiveInteger(body.round, 'round');
    const budget =
      body.budget === undefined
        ? undefined
        : { rounds: positiveInteger(object(body.budget, 'budget', ['rounds']).rounds, 'rounds') };
    const message =
      body.guidance === undefined ? undefined : object(body.guidance, 'guidance', ['text', 'role']);
    const guidance = message
      ? {
          text: string(message.text, 'text'),
          ...(message.role === undefined ? {} : { role: string(message.role, 'role') }),
        }
      : undefined;
    if (guidance && (guidance.text.includes('\0') || Buffer.byteLength(guidance.text) > 2048))
      throw new Error('Invalid suggestion');
    return {
      idempotencyKey,
      runId,
      mode,
      round,
      ...(budget ? { budget } : {}),
      ...(guidance ? { guidance } : {}),
    };
  } catch {
    throw new RpcFault('invalid_params', 'Invalid exploration request');
  }
}

export interface ForkInput {
  fork: ForkRequest;
  point: ForkPoint;
  directory: string;
}

/** Materialize only reachable immutable content. The new run receives no
 * parent database, credentials, pending decisions, tool sessions or request keys. */
export function forkInputs(
  input: ForkInput,
  profile: TaskProfile,
  revision: string,
  assets: TemplateAssets,
) {
  const { fork, point, directory } = input;
  const { mode, round, runId, guidance } = fork;
  const parent = point.task;
  if (
    !parent.explore?.modes.includes(mode) ||
    !profile.explore?.includes(mode) ||
    point.round.round !== round ||
    parent.explore.ports !== digest(profile.inputs) ||
    parent.profile !== profile.name
  )
    throw new RpcFault('stale_conflict', 'Incompatible exploration or input contract');
  if (
    guidance &&
    (!profile.guidance?.length || (guidance.role && !profile.guidance.includes(guidance.role)))
  )
    throw new RpcFault('invalid_params', 'Unknown guidance recipient');
  const state = mode === 'state';
  if (state && (!point.seed || parent.revision !== revision))
    throw new RpcFault('stale_conflict', 'Checkpoint requires the original workflow revision');
  const blobs = new BlobStore(directory, [], true);
  const copied = new Set<string>();
  function copy(sha: string) {
    if (copied.has(sha)) return;
    if (assets.add(blobs.read(sha)) !== sha) throw new Error('Invalid branch content');
    copied.add(sha);
  }
  // Auxiliary roles (in particular the verifier) keep receiving the original
  // task. Only the preparation node receives the selected implementation.
  const inputs = parent.inputs.map(port =>
    !state && port.entry ? { ...port, entry: false } : port,
  );
  for (const port of inputs) {
    copy(taskArtifact(port).digest);
    if (!port.resource) for (const file of port.files ?? []) copy(file.sha256);
  }
  const source: ArtifactRef = state
    ? point.workflow.source
    : {
        id: 'entry-source',
        version: 1,
        digest: point.round.candidate,
        kind: 'file',
        parents: [],
        producerAttemptId: null,
      };
  copy(source.digest);
  const origin: Origin = {
    runId,
    mode,
    round,
    checkpoint: point.checkpoint,
    candidate: point.round.candidate,
    verdict: point.round.verdict,
    offset: state ? (parent.origin?.offset ?? 0) + round : 0,
  };
  const seed = state ? point.seed : undefined;
  if (seed) {
    copy(seed.baseline.digest);
    if (seed.incumbent) {
      copy(seed.incumbent.candidate.ref.digest);
      if (!seed.report) throw new Error('Missing inherited report');
      copy(seed.report.digest);
      if (seed.report.evalReport?.diagnosticsRef)
        copy(seed.report.evalReport.diagnosticsRef.digest);
    }
  }
  return {
    source,
    inputs,
    origin,
    metadata: parent.metadata,
    ...(seed ? { seed } : {}),
    ...(state && point.memory ? { inheritedMemory: point.memory } : {}),
    ...(guidance ? { guidance } : {}),
  };
}
