import type { EvalGateSpec } from '../../packages/experiment/src/index.js';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import type { CompilerOptExecutor, CompilerOptSpec } from './graph.mjs';

/** Owner-internal one-candidate benchmark, not a generic public fork API. */
export interface CompilerPromptPairPlan {
  readonly pairId: string;
  readonly evaluator: { readonly id: string; readonly version: number };
  readonly limits?: EvalGateSpec['limits'];
  readonly spec: Omit<CompilerOptSpec, 'runId' | 'maxIterations' | 'routerThreshold'>;
  /** Owner-computed identity of the frozen policy, verification workload and tools. */
  readonly controlsDigest: string;
  /** If enabled, every arm must use this same read-only generator snapshot. */
  readonly memoryDigest?: string;
  readonly minImprovement: number;
  readonly prompts: { readonly baseline: string; readonly proposed: string };
}


export declare function createCompilerPromptPair(
  input: CompilerPromptPairPlan,
  saver: BaseCheckpointSaver,
  controls: {
    prepare: CompilerOptExecutor['prepare'];
    arm(label: 'baseline' | 'proposed', promptDigest: string): Omit<CompilerOptExecutor, 'prepare'>;
  },
): unknown;
