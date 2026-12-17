import type { ExecStepNode } from '@adf/kernel';
import type { PluginExecuteResult } from '@adf/plugin-sdk';
import type { Compiler } from '../compiler.js';

/** Validate a single execution result without asking an orchestrator to advance. */
export function validateStepOutputs(
  compiler: Compiler,
  node: Pick<ExecStepNode, 'outcomes' | 'outputs'>,
  attemptId: string,
  result: Extract<PluginExecuteResult, { status: 'succeeded' }>,
): void {
  if (!node.outcomes.includes(result.outcome)) {
    throw new Error('Plugin returned an undeclared outcome');
  }
  if (Object.keys(node.outputs).length !== Object.keys(result.outputs).length) {
    throw new Error('Plugin returned an incorrect set of outputs');
  }
  for (const [port, spec] of Object.entries(node.outputs)) {
    const ref = Object.hasOwn(result.outputs, port) ? result.outputs[port] : undefined;
    if (
      !ref ||
      ref.kind !== spec.kind ||
      ref.schemaRef !== spec.schemaRef ||
      ref.producerAttemptId !== attemptId
    ) {
      throw new Error(`Plugin output does not match port ${port}`);
    }
    compiler.verifyArtifact(ref);
  }
}
