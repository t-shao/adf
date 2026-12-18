type Request =
  | { kind: 'evaluate' | 'proposal'; prompt: string }
  | { kind: 'reflect'; modelInput: unknown; sourceAttempt?: number | null };

export function readGepaVersion(python: string): string;

export function runOptimizer(options: {
  python: string;
  config: { mode: 'offline' | 'real'; baselinePrompt: string; reflectionRemaining: number };
  transcript: string;
  callback(request: Request): Promise<{ status: 'ok'; value: unknown }>;
}): Promise<unknown>;
