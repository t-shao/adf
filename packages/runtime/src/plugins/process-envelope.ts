import { posix } from 'node:path';
import type { ArtifactPointer, CompiledEnvelope } from '@adf/kernel';
import { computeEnvelopeDigest, type PluginCompileInput } from '@adf/plugin-sdk';

export function normalizeSafeRelative(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    return undefined;
  }
  const path = value.replace(/\\/g, '/');
  const normalized = posix.normalize(path).replace(/\/$/, '');
  if (
    posix.isAbsolute(path) ||
    /^[A-Za-z]:/.test(normalized) ||
    path.split('/').some(part => part === '..' || part.startsWith('.adf-')) ||
    normalized === '.' ||
    normalized === '..' ||
    !normalized
  ) {
    return undefined;
  }
  return normalized;
}

export function safeRelative(value: unknown): value is string {
  return normalizeSafeRelative(value) !== undefined;
}

export function pointers(envelope: CompiledEnvelope): ArtifactPointer[] {
  return envelope.inputs.map(({ ref }) => ({
    id: ref.id,
    version: ref.version,
    digest: ref.digest,
  }));
}

export function compileProcessEnvelope(input: PluginCompileInput): CompiledEnvelope {
  const envelope = {
    plugin: input.runner,
    inputs: input.bindings,
    ...(input.logicalWorkspaceSpec ? { workspaceSpec: input.logicalWorkspaceSpec } : {}),
    ...(input.permissionPolicy ? { toolPermissions: input.permissionPolicy } : {}),
    payload: {
      config: input.config,
      outputsSpec: input.outputsSpec,
      frozenToolchainFacts: input.frozenToolchainFacts ?? {},
    },
  };
  return { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) };
}
