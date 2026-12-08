import { type CompiledEnvelope, canonicalJson, computeBindingDigest } from '@adf/kernel';
import type { EnvelopeDiff, EnvelopeDiffEntry } from './types.js';

const fields = [
  'plugin',
  'instructions',
  'promptRef',
  'skills',
  'memories',
  'inputs',
  'workspaceSpec',
  'toolPermissions',
  'payload',
  'lateBoundNotes',
  'envelopeDigest',
] as const satisfies readonly (keyof CompiledEnvelope)[];

function fieldValue(envelope: CompiledEnvelope, field: keyof CompiledEnvelope): unknown {
  if (field === 'inputs') {
    return {
      bindings: [...envelope.inputs].sort((left, right) =>
        left.consumerPort < right.consumerPort
          ? -1
          : left.consumerPort > right.consumerPort
            ? 1
            : 0,
      ),
      bindingDigest: computeBindingDigest(envelope.inputs),
    };
  }
  return envelope[field];
}

export function computeEnvelopeDiff(left: CompiledEnvelope, right: CompiledEnvelope): EnvelopeDiff {
  const entries: EnvelopeDiffEntry[] = [];
  for (const field of fields) {
    const before = fieldValue(left, field);
    const after = fieldValue(right, field);
    if (canonicalJson({ value: before }) !== canonicalJson({ value: after })) {
      entries.push({
        field,
        ...(before === undefined ? {} : { left: before }),
        ...(after === undefined ? {} : { right: after }),
      });
    }
  }
  return { entries };
}
