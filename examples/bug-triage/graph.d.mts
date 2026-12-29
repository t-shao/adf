import type { BaseCheckpointSaver, Command, StateSnapshot } from '@langchain/langgraph';
import type { Compiled } from '../../packages/cli/src/analysis/workflow-map.js';

export function repairKey(state: { runId: string }, stage: string, iteration?: number): string;

interface RepairOperations<Ref> {
  reproduce(input: { key: string; source: Ref }): Promise<Ref>;
  diagnose(input: { key: string; reproduction: Ref }): Promise<Ref>;
  fix(input: { key: string; diagnosis: Ref; reproduction: Ref; iteration: number; previous?: Ref }): Promise<Ref>;
  verify(input: { key: string; candidate: Ref; diagnosis: Ref; iteration: number }): Promise<'pass' | 'reject' | 'abort'>;
}

export function createBugTriageGraph<Ref>(operations: RepairOperations<Ref>, checkpointer: BaseCheckpointSaver): Compiled & {
  invoke(input: {runId: string; source: Ref; maxIterations: number} | Command, config: {configurable:{thread_id:string}; durability:'sync'}): Promise<unknown>;
  getState(config: {configurable:{thread_id:string}}): Promise<StateSnapshot>;
  getStateHistory(config: {configurable:{thread_id:string}}): AsyncIterable<StateSnapshot>;
};
