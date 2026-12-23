import type { Binding, CompiledEnvelope, ExecStepNode } from '@adf/kernel';

export const memoryPort = 'adfMemory';

export function memoryPointer(role: string, digest: string) {
  return { id: `adf-memory-${role}`, version: 1, digest };
}

export interface MemoryLimits {
  readonly entries: number;
  readonly catalogBytes: number;
  readonly recallCalls: number;
  readonly recallBytes: number;
}

// An adapter can only see the approved catalog and open the attempt's read-only tool.
export interface AgentMemory {
  authorize(
    role: string,
    bindings: readonly Binding[],
    declaration: unknown,
  ): {
    readonly catalog: string;
    readonly digest: string;
    readonly limits: MemoryLimits;
  };
  start(
    envelope: CompiledEnvelope,
    attemptId: string,
  ): Promise<{ readonly url: string; close(): void } | undefined>;
}

export function validMemoryPort(
  inputs: ExecStepNode['inputs'],
  inputFiles: unknown,
  stdinInputs: unknown,
) {
  return (
    inputs[memoryPort]?.kind === 'json' &&
    inputs[memoryPort]?.required === true &&
    !Object.hasOwn(inputFiles ?? {}, memoryPort) &&
    !(Array.isArray(stdinInputs) && stdinInputs.includes(memoryPort))
  );
}
