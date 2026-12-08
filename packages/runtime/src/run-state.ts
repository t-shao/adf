import {
  type ActionIntent,
  type AdvanceResult,
  type AttemptReportedSignal,
  advance,
  applyEvents,
  type RunFactsProjection,
} from '@adf/kernel';
import type { ExecutionCapabilities, PluginExecuteResult } from '@adf/plugin-sdk';
import { RpcFault } from '@adf/protocol';
import type { Compiler } from './compiler.js';
import { accepted, type RunSnapshot } from './preview.js';
import type { BlobStore } from './storage/blob-store.js';

export function append(snapshot: RunSnapshot | null, result: AdvanceResult): RunSnapshot {
  accepted(result);
  return {
    facts: applyEvents(snapshot?.facts ?? null, result.events),
    events: [...(snapshot?.events ?? []), ...result.events],
  };
}

function unavailable(): never {
  throw new RpcFault('capability_not_supported', 'Capability requires 2B');
}

function capabilities(
  facts: RunFactsProjection,
  attemptId: string,
  blobs: BlobStore,
): ExecutionCapabilities {
  return {
    runId: facts.runId,
    attemptId,
    runMode: facts.baseline.runMode,
    workspaceDir: '',
    abortSignal: new AbortController().signal,
    readBlobBytes: async (digest, maxBytes) => blobs.read(digest, maxBytes),
    readBlobUtf8: async (digest, maxBytes) =>
      new TextDecoder('utf-8', { fatal: true }).decode(blobs.read(digest, maxBytes)),
    materializeBlobToWorkspace: async () => unavailable(),
    putBlobBytes: async () => unavailable(),
    putBlobFromWorkspace: async () => unavailable(),
    runManagedProcess: async () => unavailable(),
    allocateArtifactPointer: unavailable,
    lookupAttemptAttribution: attemptId => {
      const attempt = facts.attempts[attemptId];
      if (attempt) {
        return {
          runner: attempt.runner,
          ...('compiledContext' in attempt && attempt.compiledContext
            ? { envelopeDigest: attempt.compiledContext.envelopeDigest }
            : {}),
        };
      }
      return facts.inheritedAttemptAttributions?.[attemptId];
    },
    resolveVerifiedEvalManifest: async () => unavailable(),
  };
}

function validateOutputs(
  compiler: Compiler,
  facts: RunFactsProjection,
  attemptId: string,
  result: Extract<PluginExecuteResult, { status: 'succeeded' }>,
): void {
  const attempt = facts.attempts[attemptId]!;
  const frame = facts.frames[attempt.frameInstanceId]!;
  const node = facts.bundle.graphs[frame.graphDigest]!.nodes[attempt.nodeId];
  if (node?.kind !== 'exec' || !node.outcomes.includes(result.outcome)) {
    throw new Error('Plugin returned an undeclared outcome');
  }
  if (Object.keys(node.outputs).length !== Object.keys(result.outputs).length) {
    throw new Error('Plugin returned an incorrect set of outputs');
  }
  for (const [port, spec] of Object.entries(node.outputs)) {
    const ref = Object.hasOwn(result.outputs, port) ? result.outputs[port] : undefined;
    if (!ref || ref.kind !== spec.kind || ref.schemaRef !== spec.schemaRef) {
      throw new Error(`Plugin output does not match port ${port}`);
    }
    compiler.verifyArtifact(ref);
  }
}

async function reportIntent(
  compiler: Compiler,
  blobs: BlobStore,
  facts: RunFactsProjection,
  intent: ActionIntent,
): Promise<AttemptReportedSignal | undefined> {
  if (intent.kind === 'compile') {
    try {
      const envelope = compiler.compile(facts, intent);
      return {
        id: intent.id,
        kind: 'AttemptReported',
        attemptId: intent.attemptId,
        state: 'compiled',
        compiledContext: envelope,
      };
    } catch (error) {
      return {
        id: intent.id,
        kind: 'AttemptReported',
        attemptId: intent.attemptId,
        state: 'compile_failed',
        error: String(error),
      };
    }
  }
  if (intent.kind === 'start') {
    const plugin = compiler.registry.get(intent.envelope.plugin);
    if (plugin.id !== 'builtin:router' || plugin.version !== 1) {
      return {
        id: intent.id,
        kind: 'AttemptReported',
        attemptId: intent.attemptId,
        state: 'failed',
        error: 'Execution requires 2B',
      };
    }
    try {
      const result = await plugin.execute(
        intent.envelope,
        capabilities(facts, intent.attemptId, blobs),
      );
      if (result.status === 'succeeded') {
        validateOutputs(compiler, facts, intent.attemptId, result);
        return {
          id: intent.id,
          kind: 'AttemptReported',
          attemptId: intent.attemptId,
          state: 'succeeded',
          outcome: result.outcome,
          outputs: result.outputs,
        };
      }
      return {
        id: intent.id,
        kind: 'AttemptReported',
        attemptId: intent.attemptId,
        state: 'failed',
        error: result.error,
      };
    } catch (error) {
      return {
        id: intent.id,
        kind: 'AttemptReported',
        attemptId: intent.attemptId,
        state: 'failed',
        error: String(error),
      };
    }
  }
  if (intent.kind === 'stop') {
    return {
      id: intent.id,
      kind: 'AttemptReported',
      attemptId: intent.attemptId,
      state: 'stopped',
    };
  }
  return undefined;
}

export async function drain(
  compiler: Compiler,
  blobs: BlobStore,
  snapshot: RunSnapshot,
  intents: readonly ActionIntent[],
  publish: (snapshot: RunSnapshot) => void,
): Promise<RunSnapshot> {
  const queue = [...intents];
  for (let index = 0; index < queue.length; index++) {
    const intent = queue[index]!;
    const signal = await reportIntent(compiler, blobs, snapshot.facts, intent);
    if (signal) {
      const result = advance(snapshot.facts, signal, { now: new Date().toISOString() });
      snapshot = append(snapshot, result);
      publish(snapshot);
      queue.push(...result.intents);
    }
  }
  return snapshot;
}
