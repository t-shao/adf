import type { ArtifactRef } from '../../packages/kernel/src/index.js';
import type { CompilerOptExecutor, CompilerArtifact } from '../../examples/compiler-opt/graph.mjs';
import type { CompilerPromptPairPlan } from '../../examples/compiler-opt/prompt-pair.mjs';
import type { freezeWorkloads } from './workflow.mjs';

type Host = {
  mode: 'offline' | 'real';
  python: string;
  directory: string;
  settings: { model: string; executable: string; codexVersion: string; isolation: string };
  workloads: ReturnType<typeof freezeWorkloads>;
  verifierDigest: string;
  acceptance: {
    identity: string;
    source(digest: string): Promise<CompilerArtifact>;
    open(path: string, input: {
      readOnly: boolean;
      workload: ReturnType<typeof freezeWorkloads>['holdout'];
      plan: CompilerPromptPairPlan;
      prompts?: { baseline: string; proposed: string };
    }): Promise<{
      saver: Parameters<typeof import('../../examples/compiler-opt/prompt-pair.mjs').createCompilerPromptPair>[1];
      controls: {
        prepare: CompilerOptExecutor['prepare'];
        arm(label: 'baseline' | 'proposed', promptDigest: string): Omit<CompilerOptExecutor, 'prepare'>;
      };
      loadReport(ref: CompilerArtifact): Promise<ArtifactRef>;
      close(): Promise<void> | void;
    }>;
  };
  reflect(input: unknown, slot: number): string | Promise<string>;
};

export function runExperiment(host: Host): Promise<unknown>;
