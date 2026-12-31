export const sharedOptions: Record<string, { type: 'string' | 'boolean'; default?: string }>;
export function privateDirectory(path: string): string;
export function writeReport(path: string, json: string): void;

export function buildReflectionPrompt(
  input: string | { candidate: { prompt: string }; feedback: { prompt: readonly unknown[] } },
): string;
export function searchPolicyDigest(guardrails?: string): string;
