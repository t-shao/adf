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
  return { session, initial, advance, checkpointer };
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
it.each([true, false])(
  'separates consecutive interrupts in one node (same question: %s)',
  async identical => {
    const { session } = fixture();
    const checkpointer = new MemorySaver();
    function advance(request: GraphAction) {
      const graph = new StateGraph(Annotation.Root({ answer: Annotation<string>() }))
        .addNode('check', () => {
          const first = interrupt({ name: 'a' });
          const second = interrupt({ name: identical ? 'a' : 'b' });
          return { answer: [first.decision, second.decision].join('/') };
        })
        .addEdge(START, 'check')
        .addEdge('check', END)
        .compile({ checkpointer });
      return advanceGraph(graph, session, request, () => ({ answer: '' }));
    }
    const first = await advance({ action: 'run' });
    const second = await advance({
      action: 'decide',
      approval: first.gate!.id!,
      decision: 'approve',
    });
    expect(second.gate?.id).toBeTruthy();
    expect(second.gate?.id).not.toBe(first.gate?.id);
    expect((await advance({ action: 'resume' })).gate?.id).toBe(second.gate?.id);
    const last = await advance({
      action: 'decide',
      approval: second.gate!.id!,
      decision: 'reject',
    });
    expect(last.snapshot.values.answer).toBe('approve/reject');
    expect(last.gate).toBeUndefined();
  },
);

it('collects independent decisions before resuming a parallel superstep', async () => {
  const { session } = fixture();
  const checkpointer = new MemorySaver();
  const continued = vi.fn();
  function advance(request: GraphAction) {
    const graph = new StateGraph(
      Annotation.Root({ a: Annotation<string>(), b: Annotation<string>() }),
    )
      .addNode('left', () => {
        const choice = interrupt({ item: 'a' });
        continued('a');
        return { a: choice.decision };
      })
      .addNode('right', () => {
        const choice = interrupt({ item: 'b' });
        continued('b');
        return { b: choice.decision };
      })
      .addEdge(START, 'left')
      .addEdge(START, 'right')
      .addEdge('left', END)
      .addEdge('right', END)
      .compile({ checkpointer });
    return advanceGraph(graph, session, request, () => ({ a: '', b: '' }));
  }
  const first = await advance({ action: 'run' });
  const second = await advance({
    action: 'decide',
    approval: first.gate!.id!,
    decision: 'approve',
  });
  expect(continued).not.toHaveBeenCalled();
  expect(second.gate?.id).not.toBe(first.gate?.id);
  expect((await advance({ action: 'resume' })).gate?.id).toBe(second.gate?.id);
  await expect(
    advance({ action: 'decide', approval: first.gate!.id!, decision: 'reject' }),
  ).rejects.toThrow(/Stale/);
  const last = await advance({ action: 'decide', approval: second.gate!.id!, decision: 'reject' });
  expect(continued).toHaveBeenCalledTimes(2);
  expect(last.snapshot.values).toEqual(
    first.gate?.value.item === 'a' ? { a: 'approve', b: 'reject' } : { a: 'reject', b: 'approve' },
  );
  expect(last.gate).toBeUndefined();
});
it.each(['left', 'right'])(
  'matches repeated prompts when only %s needs another approval',
  async repeat => {
    const { session, checkpointer } = fixture();
    const state = Annotation.Root({ first: Annotation<string>(), second: Annotation<string>() });
    function review(side: string) {
      const answers = [interrupt({ request: 'shared' }).decision];
      if (side === repeat) answers.push(interrupt({ request: 'shared' }).decision);
      return answers.join('/');
    }
    function advance(request: GraphAction) {
      const graph = new StateGraph(state)
        .addNode('left', () => ({ first: review('left') }))
        .addNode('right', () => ({ second: review('right') }))
        .addEdge(START, 'left')
        .addEdge(START, 'right')
        .addEdge('left', END)
        .addEdge('right', END)
        .compile({ checkpointer });
      return advanceGraph(graph, session, request, () => ({ first: '', second: '' }));
    }
    let stateAtGate = await advance({ action: 'run' });
    const approvals = new Set<string>();
    for (const decision of ['approve', 'approve', 'reject'] as const) {
      const approval = stateAtGate.gate!.id!;
      approvals.add(approval);
      stateAtGate = await advance({ action: 'decide', decision, approval });
    }
    expect(approvals.size).toBe(3);
    expect(stateAtGate.gate).toBeUndefined();
    expect(stateAtGate.snapshot.values).toEqual({
      first: repeat === 'left' ? 'approve/reject' : 'approve',
      second: repeat === 'right' ? 'approve/reject' : 'approve',
    });
  },
);

it('recovers an indexed resume command that crashed before the task saw the answer', async () => {
  const { session, advance, checkpointer } = fixture();
  const { gate, snapshot } = await advance({ action: 'run' });
  const id = gate!.id!;
  const response = { document: 'brief', decision: 'approve' };
  session.receipts.recordDecision(
    {
      key: session.runId,
      manifestDigest: session.manifestDigest,
      inputDigest: digest(gate!.value),
    },
    id,
    'approve',
  );
  await checkpointer.putWrites(snapshot.config, [['__resume__', [response]]], id);
  expect((await advance({ action: 'resume' })).snapshot.values.outcome).toBe('approve');
});

it('refuses a task prefix without matching decision evidence', async () => {
  const { advance, checkpointer } = fixture();
  const { gate, snapshot } = await advance({ action: 'run' });
  await checkpointer.putWrites(
    snapshot.config,
    [['__resume__', [{ document: 'brief', decision: 'reject' }]]],
    snapshot.tasks[0]!.id,
  );
  await expect(
    advance({ action: 'decide', approval: gate!.id!, decision: 'approve' }),
  ).rejects.toThrow('reconciliation');
});
