import type { ArtifactRef } from '../../packages/kernel/src/index.js';
import type { CompilerOptExecutor, CompilerArtifact } from '../../packages/runtime/src/native/compiler-opt.js';
import type { CompilerPromptPairPlan } from '../../packages/runtime/src/native/compiler-prompt-pair.js';
import type { freezeWorkloads } from './workflow.mjs';

type Host = {
  mode: 'offline' | 'real';
  python: string;
  directory: string;
  settings: { model: string; executable: string; codexVersion: string; isolation: string };
  workloads: ReturnType<typeof freezeWorkloads>;
  verifierDigest: string;
  nativeAcceptance: {
    identity: string;
    source(digest: string): Promise<CompilerArtifact>;
    open(path: string, input: {
      readOnly: boolean;
      workload: ReturnType<typeof freezeWorkloads>['holdout'];
      plan: CompilerPromptPairPlan;
      prompts?: { baseline: string; proposed: string };
    }): Promise<{
      saver: Parameters<typeof import('../../packages/runtime/src/native/compiler-prompt-pair.js').createCompilerPromptPair>[1];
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
