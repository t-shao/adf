export const baselinePrompt: string;
export const source: string;
export const sourceDigest: string;
export type Workload = {
  manifest: string;
  digest: string;
  verifier: string;
  testSet: string;
  expected: string;
};
export function freezeWorkloads(
  toolchain: Record<string, string>,
  fixtureVerifier?: string,
): { dev: Workload; holdout: Workload };
