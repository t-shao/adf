/** Stable operation keys shared by graph execution and evidence lookup. */
export function compilerKey(runId: string, role: string, iteration: number) {
  return JSON.stringify([runId, 'compiler-opt/v1', role, iteration]);
}

export function repairKey(state: { runId: string }, stage: string, iteration = 0): string {
  return JSON.stringify(['adf-bug-triage/v1', state.runId, stage, iteration]);
}
