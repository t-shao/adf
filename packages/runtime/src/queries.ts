import {
  canonicalJson,
  type KernelEvent,
  projectTrajectory,
  projectWaitingReasons,
  type RunFactsProjection,
  resolveGraphOutputs,
} from '@adf/kernel';
import {
  type EventsParams,
  type EventsResult,
  type InspectRunResult,
  type OversizedCasSpill,
  type RpcContext,
  RpcFault,
  type RunSummary,
} from '@adf/protocol';
import type { RunSnapshot } from './preview.js';
import type { BlobStore } from './storage/blob-store.js';

export function summarize(facts: RunFactsProjection): RunSummary {
  return {
    runId: facts.runId,
    runMode: facts.baseline.runMode,
    status: facts.status,
    headEventSeq: facts.eventSeq,
  };
}

export function inspectRun(facts: RunFactsProjection): InspectRunResult {
  const outputs =
    facts.status === 'completed' && facts.completedOutcome !== undefined
      ? resolveGraphOutputs(facts, facts.rootFrameId, facts.completedOutcome)
      : undefined;
  return structuredClone({
    run: summarize(facts),
    factsSummary: {
      status: facts.status,
      bundleDigest: facts.bundle.bundleDigest,
      rootFrameId: facts.rootFrameId,
      activations: facts.activations,
      writeLocks: facts.writeLocks,
    },
    frames: facts.frames,
    openGates: Object.values(facts.activations).flatMap(activation =>
      activation.gate?.status === 'open' ? [activation.gate] : [],
    ),
    trajectory: projectTrajectory(facts),
    checkpoints: facts.checkpoints,
    waitingReasons: projectWaitingReasons(facts),
    ...(outputs?.ok ? { outputs: outputs.outputs } : {}),
    executionsSummary: Object.values(facts.attempts).flatMap(attempt =>
      'compiledContext' in attempt && attempt.compiledContext
        ? [
            {
              attemptId: attempt.id,
              status: attempt.status,
              executionKind: 'in_process',
              envelopeDigest: attempt.compiledContext.envelopeDigest,
            },
          ]
        : [],
    ),
    headEventSeq: facts.eventSeq,
  } satisfies InspectRunResult);
}

export async function spill(
  blobs: BlobStore,
  result: unknown,
  event?: KernelEvent,
): Promise<OversizedCasSpill> {
  const bytes = Buffer.from(canonicalJson(result));
  const stored = await blobs.putBytes(bytes);
  return {
    oversized: true,
    ...(event === undefined ? {} : { eventSeq: event.eventSeq, kind: event.kind }),
    blobDigest: stored.digest,
    byteLength: stored.byteLength,
  };
}

export async function eventsPage(
  blobs: BlobStore,
  snapshot: RunSnapshot,
  params: EventsParams,
  context: RpcContext,
): Promise<EventsResult> {
  const { afterEventSeq } = params;
  const limit = params.limit ?? 100;
  const maxBytes = params.maxBytes ?? context.maxFrameBytes;
  if (
    !Number.isSafeInteger(afterEventSeq) ||
    afterEventSeq < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  ) {
    throw new RpcFault('invalid_params');
  }
  const events: (KernelEvent | OversizedCasSpill)[] = [];
  let nextCursor = afterEventSeq;
  const headEventSeq = snapshot.facts.eventSeq;
  function result(items = events, cursor = nextCursor): EventsResult {
    return { events: items, nextCursor: cursor, headEventSeq, hasMore: cursor < headEventSeq };
  }
  for (const event of snapshot.events) {
    if (event.eventSeq <= afterEventSeq) {
      continue;
    }
    if (events.length >= limit) {
      break;
    }
    if (!context.fits(result([...events, event], event.eventSeq), maxBytes)) {
      if (events.length) {
        break;
      }
      const placeholder = await spill(blobs, event, event);
      if (
        params.maxBytes !== undefined &&
        !context.fits(result([placeholder], event.eventSeq), maxBytes)
      ) {
        throw new RpcFault('invalid_params', 'maxBytes cannot fit an event spill');
      }
      events.push(placeholder);
      nextCursor = event.eventSeq;
      break;
    }
    events.push(event);
    nextCursor = event.eventSeq;
  }
  const page = result();
  if (params.maxBytes !== undefined && !context.fits(page, maxBytes)) {
    throw new RpcFault('invalid_params', 'maxBytes cannot fit the events response');
  }
  return structuredClone(page);
}
