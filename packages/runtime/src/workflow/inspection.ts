/**
 * Public channel names for inspection. These are annotations on native graph
 * nodes, never a second execution plan. Keep values and task options out.
 */
export interface StepMetadata {
  kind: 'worker' | 'state' | 'interrupt' | 'parallel' | 'disabled';
  role?: string;
  reads: readonly string[];
  writes: readonly string[];
}

/** Check the documented business fields against the graph's state type.
 * A Send destination can take a different input type from the main graph. */
export function stepMetadata<State, Input = State>() {
  return (
    execution: Exclude<StepMetadata['kind'], 'worker'> | { worker: string },
    reads: readonly (keyof Input & string)[],
    writes: readonly (keyof State & string)[],
  ) => {
    const adfStep: StepMetadata =
      typeof execution === 'string'
        ? { kind: execution, reads, writes }
        : { kind: 'worker', role: execution.worker, reads, writes };
    return { metadata: { adfStep } };
  };
}
