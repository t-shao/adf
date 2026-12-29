export interface AsiFeedback {
  score: number;
  hardPassed: boolean;
  failureStage: string | null;
  counterexample: string | null;
  diagnostics: string;
  atifSummary: string;
  generatedSummary: string;
  attemptSlot: number;
}
export interface SearchConfig {
  baselinePrompt: string;
  devFeedback: string[];
  devPareto: string[];
  reflectionMinibatchSize: number;
  useMerge: boolean;
  maxMetricCalls: number;
  reflectionRemaining: number;
  mode: 'offline' | 'real';
}
export interface SearchCallbacks {
  evaluate(prompt: string, taskId: string): Promise<AsiFeedback>;
  reflect(modelInput: unknown): Promise<string>;
  proposal(prompt: string): void;
}
export function runOptimizer(options: {
  python: string;
  config: SearchConfig;
  transcript: string;
  callbacks: SearchCallbacks;
}): Promise<{
  kind: 'done';
  gepaVersion: '0.1.4';
  gepaBest?: { prompt: string };
  stop: 'finished' | 'owner_budget';
}>;
