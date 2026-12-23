import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { Annotation, END, interrupt, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { expect, it, onTestFinished, vi } from 'vitest';
import { advanceGraph, type GraphAction, ReceiptStore } from '../src/host/index.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-session-'));
  const receipts = new ReceiptStore(join(dir, 'receipts.sqlite'));
  onTestFinished(() => {
    receipts.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const checkpointer = new MemorySaver();
  const session = {
    runId: 'proof',
    manifestDigest: digest(['revision', 1]),
    recursionLimit: 10,
    receipts,
  };
  const state = Annotation.Root({ document: Annotation<string>(), outcome: Annotation<string>() });
  const initial = vi.fn(() => ({ document: 'brief' }));
  function advance(request: GraphAction) {
    // Every command reconstructs the graph. No CLI profile or built-in graph is involved.
    const graph = new StateGraph(state)
      .addNode('proofread', ({ document }) => {
        const review = interrupt({ document });
        if (review.document !== document) throw new Error('Wrong approval');
        return { outcome: review.decision };
      })
      .addEdge(START, 'proofread')
      .addEdge('proofread', END)
      .compile({ checkpointer });
    return advanceGraph(graph, session, request, initial);
  }
  return { session, initial, advance };
}

it('lets a native graph interrupt, claim the exact decision and finish only once', async () => {
  const { advance, initial } = fixture();
  const claimDecision = vi.fn();
  await advance({ action: 'status' });
  expect(initial).not.toHaveBeenCalled();
  const { gate } = await advance({ action: 'run' });
  if (!gate?.id) throw new Error('Missing interrupt');
  const request = {
    action: 'decide',
    decision: 'approve',
    approval: gate.id,
    claimDecision,
  } as const;
  await expect(advance({ ...request, approval: 'old' })).rejects.toThrow(/Stale/);
  await expect(advance({ ...request, action: 'resume' })).rejects.toThrow(/Invalid/);
  expect(claimDecision).not.toHaveBeenCalled();
  expect((await advance({ action: 'resume' })).gate?.id).toBe(gate.id);
  const { snapshot } = await advance(request);
  expect(snapshot.values).toMatchObject({ document: 'brief', outcome: 'approve' });
  expect(snapshot.next).toEqual([]);
  await expect(advance(request)).rejects.toThrow(/Stale/);
  expect((await advance({ action: 'resume' })).snapshot.config).toEqual(snapshot.config);
  expect(claimDecision).toHaveBeenCalledOnce();
  expect(initial).toHaveBeenCalledOnce();
});

it('uses the durable decision after interruption between receipt commit and graph resume', async () => {
  const { advance, initial, session } = fixture();
  const { gate } = await advance({ action: 'run' });
  if (!gate?.id) throw new Error('Missing interrupt');
  session.receipts.recordDecision(
    { key: session.runId, manifestDigest: session.manifestDigest, inputDigest: digest(gate.value) },
    gate.id,
    'reject',
  );
  expect((await advance({ action: 'status' })).decisionRecorded).toBe(true);
  const claimDecision = vi.fn();
  await expect(
    advance({ action: 'decide', decision: 'approve', approval: gate.id, claimDecision }),
  ).rejects.toThrow(/already recorded/);
  expect(claimDecision).not.toHaveBeenCalled();
  const { snapshot, gate: pending } = await advance({ action: 'resume' });
  expect(pending).toBeUndefined();
  expect(snapshot.values.outcome).toBe('reject');
  expect(initial).toHaveBeenCalledOnce();
});
