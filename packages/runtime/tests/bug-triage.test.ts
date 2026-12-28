import { fileURLToPath } from 'node:url';
import { Command, MemorySaver } from '@langchain/langgraph';
import { expect, it } from 'vitest';

interface BugTriageOperations {
  reproduce(input: { key: string; source: string }): Promise<string>;
  diagnose(input: { key: string; reproduction: string }): Promise<string>;
  fix(input: {
    key: string;
    diagnosis: string;
    reproduction: string;
    iteration: number;
    previous?: string;
  }): Promise<string>;
  verify(input: {
    key: string;
    candidate: string;
    iteration: number;
  }): Promise<'pass' | 'reject' | 'abort'>;
}

// The external JS sample has no declaration file. Type the port used by this fixture.
const sample = fileURLToPath(new URL('../../../examples/bug-triage/graph.mjs', import.meta.url));
const {
  createBugTriageGraph,
}: {
  createBugTriageGraph(
    ops: BugTriageOperations,
    saver: MemorySaver,
  ): {
    invoke(
      input: { runId: string; source: string; maxIterations: number } | Command | null,
      config: { configurable: { thread_id: string } },
    ): Promise<{ diagnosis: string; outcome?: string }>;
    getState(config: { configurable: { thread_id: string } }): Promise<{
      next: readonly string[];
      values: { outcome?: string };
    }>;
  };
} = await import(sample);

function fixture(results: readonly ('pass' | 'reject' | 'abort')[]) {
  const carried: (string | undefined)[] = [];
  const effects: string[] = [];
  const accepted = new Map<string, { binding: string; value: string }>();
  function run<T extends string>(input: { key: string }, effect: () => T): T {
    const existing = accepted.get(input.key);
    const binding = JSON.stringify(input);
    if (existing) {
      expect(existing.binding).toBe(binding);
      return existing.value as T;
    }
    const value = effect();
    effects.push(input.key);
    accepted.set(input.key, { binding, value });
    return value;
  }
  const ops: BugTriageOperations = {
    async reproduce(input) {
      return run(input, () => `repro:${input.source}`);
    },
    async diagnose(input) {
      return run(input, () => `diag:${input.reproduction}`);
    },
    async fix(input) {
      return run(input, () => {
        carried.push(input.previous);
        return `candidate-${input.iteration}`;
      });
    },
    async verify(input) {
      return run(input, () => {
        expect(input.candidate).toBe(`candidate-${input.iteration}`);
        return results[input.iteration - 1] ?? 'reject';
      });
    },
  };
  return { ops, carried, effects };
}

it.each([
  {
    verifies: ['reject', 'pass'] as const,
    decision: 'approve',
    outcome: 'verified',
    carry: [undefined, 'candidate-1'],
  },
  {
    verifies: ['reject', 'reject'] as const,
    decision: 'approve',
    outcome: 'budget_exhausted',
    carry: [undefined, 'candidate-1'],
  },
  { verifies: ['abort'] as const, decision: 'approve', outcome: 'aborted', carry: [undefined] },
  { verifies: [], decision: 'reject', outcome: 'rejected', carry: [] },
  { verifies: [], decision: 'abort', outcome: 'aborted', carry: [] },
])('resumes review once and preserves exact carry: $outcome', async test => {
  const f = fixture(test.verifies);
  const saver = new MemorySaver();
  const config = { configurable: { thread_id: 'review-thread' } };
  const first = createBugTriageGraph(f.ops, saver);
  const input = await first.invoke({ runId: 'run', source: 'case', maxIterations: 2 }, config);
  expect(f.effects).toHaveLength(2);
  const before = await first.getState(config);
  expect(before.next).toEqual(['review']);
  const next = createBugTriageGraph(f.ops, saver);
  const decision = {
    id: JSON.stringify(['adf-bug-triage/v1', 'run', 'review', 0]),
    diagnosis: input.diagnosis,
    decision: test.decision,
  };
  const result = await next.invoke(new Command({ resume: decision }), config);
  expect(result.outcome).toBe(test.outcome);
  expect(f.carried).toEqual(test.carry);
  const count = f.effects.length;
  expect(count).toBe(2 + test.carry.length * 2);
  try {
    await next.invoke(new Command({ resume: decision }), config);
  } catch {
    /* no pending interrupt */
  }
  expect(f.effects).toHaveLength(count);
  expect((await next.getState(config)).values.outcome).toBe(test.outcome);
});

it('rejects stale decisions and validates the budget before executing effects', async () => {
  const f = fixture([]);
  const graph = createBugTriageGraph(f.ops, new MemorySaver());
  const cfg = { configurable: { thread_id: 'main' } };
  await expect(
    graph.invoke(
      { runId: 'invalid', source: 'case', maxIterations: 0 },
      { configurable: { thread_id: 'invalid' } },
    ),
  ).rejects.toThrow('budget');
  expect(f.effects).toHaveLength(0);
  await graph.invoke({ runId: 'main', source: 'case', maxIterations: 1 }, cfg);
  await expect(
    graph.invoke(
      new Command({ resume: { id: 'stale', diagnosis: 'other', decision: 'approve' } }),
      cfg,
    ),
  ).rejects.toThrow('review decision');
  expect(f.effects).toHaveLength(2);
});

it('replays a stable key after accepted fix but lost response', async () => {
  const f = fixture(['pass']);
  const fix = f.ops.fix;
  let lost = true;
  f.ops.fix = async input => {
    const output = await fix(input);
    if (lost) {
      lost = false;
      throw new Error('lost response');
    }
    return output;
  };
  const saver = new MemorySaver();
  const cfg = { configurable: { thread_id: 'retry' } };
  const graph = createBugTriageGraph(f.ops, saver);
  const input = await graph.invoke({ runId: 'retry', source: 'case', maxIterations: 2 }, cfg);
  await expect(
    graph.invoke(
      new Command({
        resume: {
          id: JSON.stringify(['adf-bug-triage/v1', 'retry', 'review', 0]),
          diagnosis: input.diagnosis,
          decision: 'approve',
        },
      }),
      cfg,
    ),
  ).rejects.toThrow('lost response');
  expect((await createBugTriageGraph(f.ops, saver).invoke(null, cfg)).outcome).toBe('verified');
  expect(f.carried).toEqual([undefined]);
  expect(f.effects).toHaveLength(4);
});
