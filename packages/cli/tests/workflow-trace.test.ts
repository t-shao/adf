import { Command, MemorySaver } from '@langchain/langgraph';
import { expect, it } from 'vitest';
import { createBugTriageGraph } from '../../../examples/bug-triage/graph.mjs';
import { visitAncestry } from '../src/analysis/checkpoint-history.js';
import { type WorkflowMap, WorkflowTrace } from '../src/analysis/workflow-map.js';
import { visits } from '../src/web/ui/workflow-path.js';

it.each(['approve', 'reject'])(
  'distinguishes pending writes from committed transitions on %s',
  async decision => {
    const config = { configurable: { thread_id: 'trace' }, durability: 'sync' as const };
    const saver = new MemorySaver();
    const graph = createBugTriageGraph(
      {
        reproduce: async () => 'reproduction',
        diagnose: async () => 'diagnosis',
        fix: async () => 'candidate',
        verify: async () => 'pass',
      },
      saver,
    );

    async function readTrace() {
      const head = await graph.getState(config);
      const trace = await WorkflowTrace.open(graph);
      const complete = await visitAncestry(head, graph.getStateHistory(config), (parent, child) => {
        trace!.record(parent, child);
        return true;
      });
      return trace!.finish(head, !complete);
    }

    // Observe the actual getState / getStateHistory difference after a pending
    // write is stored, just before its child checkpoint becomes visible.
    let during: WorkflowMap | undefined;
    const put = saver.put.bind(saver);
    saver.put = async (...args) => {
      const values = args[1].channel_values;
      if (!during && (decision === 'approve' ? values.candidate : values.outcome === 'rejected')) {
        during = await readTrace();
      }
      return put(...args);
    };

    await graph.invoke({ runId: 'trace', source: 'input', maxIterations: 2 }, config);
    const gate = (await graph.getState(config)).tasks[0]!.interrupts[0]!;
    const value = gate.value as { id: string; diagnosis: string };
    await graph.invoke(new Command({ resume: { [gate.id!]: { ...value, decision } } }), config);

    expect(during?.partial).toBe(true);
    expect(during?.steps.find(step => step.nodes.includes('diagnose'))?.nodes).toEqual([
      'diagnose',
    ]);
    expect(during?.steps.at(-1)?.nodes).toEqual([decision === 'approve' ? 'review' : 'diagnose']);
    expect(visits(during!, during!.steps.length).nodes.has('__end__')).toBe(false);

    const committed = await readTrace();
    expect(committed.partial).toBe(false);
    expect(committed.steps.find(step => step.nodes.includes('review'))?.reviewed).toBe(true);
    expect(committed.steps.some(step => step.nodes.includes('fix'))).toBe(decision === 'approve');
    expect(visits(committed, committed.steps.length).nodes.has('__end__')).toBe(true);
  },
);
