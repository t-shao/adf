import { join } from 'node:path';
import { type CompiledEnvelope, canonicalJson } from '@adf/kernel';
import type { AgentMemory } from '../../plugins/agent-memory.js';
import { appendMemoryLog } from './activity.js';
import type { MemoryRun } from './run.js';
import { serveRecall } from './transport.js';

export function agentMemory(run: MemoryRun, directory: string): AgentMemory {
  return {
    authorize: (role, bindings, declaration) => run.authorize(role, bindings, declaration),
    start: (envelope, attemptId) => startRecall(run, directory, envelope, attemptId),
  };
}

async function startRecall(
  run: MemoryRun,
  directory: string,
  envelope: CompiledEnvelope,
  attemptId: string,
) {
  const permission = envelope.toolPermissions?.memory;
  if (
    !permission ||
    typeof permission !== 'object' ||
    !('role' in permission) ||
    typeof permission.role !== 'string'
  )
    throw new Error('Missing memory grant');
  const { role } = permission;
  const { digest, limits, catalog } = run.authorize(
    role,
    envelope.inputs,
    (envelope.payload.config as Record<string, unknown>).memory,
  );
  if (canonicalJson(permission) !== canonicalJson({ role, digest, limits }))
    throw new Error('Memory grant does not match the approved snapshot');
  if (!catalog) return;
  const audit = (event: object) => {
    const row = {
      attemptId,
      envelopeDigest: envelope.envelopeDigest,
      role,
      snapshot: digest,
      ...event,
    };
    appendMemoryLog(join(directory, 'memory-recall.jsonl'), canonicalJson(row), true);
  };
  const session = run.session(role, audit);
  const tool = {
    name: 'recall',
    description:
      'Read development evidence or uncertain advice for one catalog ID. At most ' +
      limits.recallCalls +
      ' calls and ' +
      limits.recallBytes +
      ' UTF-8 bytes per session.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', enum: session.ids } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  };
  audit({ event: 'start' });
  const server = await serveRecall(tool, session.recall, event => audit({ event }));
  return {
    url: server.url,
    close() {
      server.close();
      audit({ event: 'closed' });
    },
  };
}
