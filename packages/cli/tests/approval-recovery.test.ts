import { computeCanonicalDigest as digest } from '@adf/kernel';
import { advanceGraph, type GraphAction, ReceiptStore } from '@adf/runtime/host';
import { Annotation, END, interrupt, START, StateGraph } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { expect, it, onTestFinished } from 'vitest';

const state = Annotation.Root({ left: Annotation<string>(), right: Annotation<string>() });
type Graph = Parameters<typeof advanceGraph<typeof state.State>>[0];
type Progress = Awaited<ReturnType<typeof advanceGraph>>;

function fixture(compile: (checkpointer: SqliteSaver) => Graph) {
  const checkpointer = SqliteSaver.fromConnString(':memory:');
  const receipts = new ReceiptStore(':memory:');
  onTestFinished(() => {
    checkpointer.db.close();
    receipts.close();
  });
  const session = { runId: 'review', manifestDigest: digest('v1'), recursionLimit: 10, receipts };
  function advance(request: GraphAction) {
    return advanceGraph(compile(checkpointer), session, request, () => ({ left: '', right: '' }));
  }
  function decide(progress: Progress, decision: 'approve' | 'reject' = 'approve') {
    const approval = progress.gate?.id;
    if (!approval) throw new Error('Missing approval');
    return advance({ action: 'decide', approval, decision });
  }
  return { checkpointer, advance, decide };
}

function ask(): string {
  return interrupt({ request: 'Confirm' }).decision;
}

function parallel(rightCount: number) {
  return fixture(checkpointer =>
    new StateGraph(state)
      .addNode('first', () => ({ left: [ask(), ask()].join('/') }))
      .addNode('second', () => ({ right: Array.from({ length: rightCount }, ask).join('/') }))
      .addEdge(START, 'first')
      .addEdge(START, 'second')
      .addEdge('first', END)
      .addEdge('second', END)
      .compile({ checkpointer }),
  );
}

it('finishes a third approval after a sibling has answered two identical questions', async () => {
  const { advance, decide } = parallel(3);
  let progress = await advance({ action: 'run' });
  const approvals = new Set<string>();
  for (const choice of ['approve', 'approve', 'approve', 'approve', 'reject'] as const) {
    approvals.add(progress.gate!.id!);
    progress = await decide(progress, choice);
  }
  expect(approvals.size).toBe(5);
  expect(progress.gate).toBeUndefined();
  expect(progress.snapshot.values).toEqual({
    left: 'approve/approve',
    right: 'approve/approve/reject',
  });
});

it('replays the second answer after a transient failure between identical questions', async () => {
  let firstAnswers = 0;
  const { advance, decide } = fixture(checkpointer =>
    new StateGraph(state)
      .addNode('review', () => {
        const left = ask();
        firstAnswers += 1;
        if (firstAnswers === 2) throw new Error('Transient failure');
        return { left, right: ask() };
      })
      .addEdge(START, 'review')
      .addEdge('review', END)
      .compile({ checkpointer }),
  );
  const second = await decide(await advance({ action: 'run' }));
  await expect(decide(second)).rejects.toThrow('Transient failure');
  const resumed = await advance({ action: 'resume' });
  expect(resumed.gate).toBeUndefined();
  expect(resumed.snapshot.values).toEqual({ left: 'approve', right: 'approve' });
});

it('rejects exchanged task prefixes even when the two questions are identical', async () => {
  const { checkpointer, advance, decide } = parallel(2);
  const first = await advance({ action: 'run' });
  const third = await decide(await decide(first), 'reject');
  const fourth = await decide(third);
  const { config, tasks } = fourth.snapshot;
  const tuple = await checkpointer.getTuple(config);
  const prefixes = tuple?.pendingWrites?.filter(
    ([id, channel]) => channel === '__resume__' && tasks.some(task => task.id === id),
  );
  expect(prefixes).toHaveLength(2);
  const [firstId, , firstAnswers] = prefixes![0]!;
  const [secondId, , secondAnswers] = prefixes![1]!;
  expect(firstAnswers).not.toEqual(secondAnswers);
  await checkpointer.putWrites(config, [['__resume__', secondAnswers]], firstId);
  await checkpointer.putWrites(config, [['__resume__', firstAnswers]], secondId);
  await expect(decide(fourth)).rejects.toThrow(/reconciliation|conflict/i);
});

it('resumes a nested graph alongside a branch that still has a pending approval', async () => {
  const { advance, decide } = fixture(checkpointer => {
    const child = new StateGraph(Annotation.Root({ left: Annotation<string>() }))
      .addNode('review', () => ({ left: [ask(), ask(), ask()].join('/') }))
      .addEdge(START, 'review')
      .addEdge('review', END)
      .compile();
    return new StateGraph(state)
      .addNode('nested', child)
      .addNode('sibling', () => ({ right: [ask(), ask(), ask(), ask()].join('/') }))
      .addEdge(START, 'sibling')
      .addEdge('sibling', END)
      .addEdge(START, 'nested')
      .addEdge('nested', END)
      .compile({ checkpointer });
  });
  let progress = await advance({ action: 'run' });
  for (let index = 0; index < 7; index++) {
    progress = await decide(
      progress,
      progress.snapshot.tasks.some(
        task =>
          task.name === 'nested' && task.interrupts.some(gate => gate.id === progress.gate?.id),
      )
        ? 'approve'
        : 'reject',
    );
  }
  expect(progress.gate).toBeUndefined();
  expect(progress.snapshot.values).toEqual({
    left: 'approve/approve/approve',
    right: 'reject/reject/reject/reject',
  });
});

it.each(['before reading', 'after reading', 'before forwarding'])(
  'keeps nested approvals distinct on failure %s an interruption',
  async fault => {
    let crash = false;
    function failOnce() {
      if (!crash) return;
      crash = false;
      throw new Error('child failed');
    }
    const { checkpointer, advance, decide } = fixture(checkpointer => {
      const child = new StateGraph(state)
        .addNode('review', () => {
          if (fault === 'before reading') failOnce();
          const left = ask();
          if (fault === 'after reading') failOnce();
          return { left, right: ask() };
        })
        .addEdge(START, 'review')
        .addEdge('review', END)
        .compile();
      return new StateGraph(state)
        .addNode('nested', child)
        .addEdge(START, 'nested')
        .addEdge('nested', END)
        .compile({ checkpointer });
    });
    const first = await advance({ action: 'run' });
    // Fail between persisting the child's second question and updating the parent.
    if (fault === 'before forwarding') {
      const write = checkpointer.putWrites.bind(checkpointer);
      checkpointer.putWrites = async (config, writes, ...rest) => {
        if (!config.configurable?.checkpoint_ns && writes.some(([key]) => key === '__interrupt__'))
          failOnce();
        return write(config, writes, ...rest);
      };
    }
    crash = true;
    await expect(decide(first)).rejects.toThrow('child failed');
    const second = await advance({ action: 'resume' });
    expect(second.gate?.id).toBeTruthy();
    expect(second.gate?.id).not.toBe(first.gate?.id);
    const done = await decide(second, 'reject');
    expect(done.snapshot.values).toEqual({ left: 'approve', right: 'reject' });
    expect(done.gate).toBeUndefined();
  },
);
