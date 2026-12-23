import { canonicalJson } from '@adf/kernel';
import type { ExecutionCapabilities, ManagedProcessResult } from '@adf/plugin-sdk';
import {
  type AgentSession,
  eventBytes,
  type SessionEvent,
  sessionLimits,
} from '../execution/session.js';

/** Only classify failed processes. Retry events and stderr can also occur on successful turns. */
export function codexFailure(result: ManagedProcessResult, jsonEvents: boolean) {
  if (result.timedOut) return 'codex_process_timeout';
  const unknown = 'codex_process_failed';
  if (!jsonEvents || result.signal || result.stdoutTruncated) return unknown;
  const stream = result.stdoutPreview.trimEnd();
  if (!stream) return unknown;
  try {
    const event = JSON.parse(stream.slice(stream.lastIndexOf('\n') + 1));
    if (event?.type !== 'turn.failed') return unknown;
    const message = event.error?.message;
    if (typeof message !== 'string') return unknown;
    if (/^workspace routing discovery (failed|timed out)$/i.test(message))
      return 'codex_workspace_routing_failed';
    if (/^(exceeded retry limit, last status: )?429 Too Many Requests\b/i.test(message))
      return 'codex_rate_limited';
    if (message.startsWith('{') && JSON.parse(message)?.error?.code === 'model_not_found')
      return 'codex_model_unavailable';
  } catch {
    // An incomplete or unfamiliar event must never expose raw provider output.
  }
  return unknown;
}

function visible(item: Record<string, unknown>): SessionEvent | undefined {
  switch (item.type) {
    case 'agent_message':
      if (typeof item.text === 'string' && item.text.trim())
        return { kind: 'message', text: item.text };
      return;
    case 'command_execution':
      return {
        kind: 'command',
        exitCode:
          typeof item.exit_code === 'number' && Number.isSafeInteger(item.exit_code)
            ? item.exit_code
            : null,
      };
    case 'file_change':
    case 'mcp_tool_call':
      return {
        kind: item.type === 'file_change' ? 'edit' : 'tool',
        succeeded: item.status === 'completed',
      };
  }
}

/** Parse only completed public items. Never save a raw line, command, argument or tool result. */
export function visibleSession(stream: string, truncated = false): AgentSession {
  const events: SessionEvent[] = [];
  let completed = false;
  let partial = truncated;
  let remaining: number = sessionLimits.bytes;
  for (const line of stream.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'turn.completed') completed = true;
      if (event.type !== 'item.completed') continue;
      const item = visible(event.item);
      if (!item) continue;
      remaining -= eventBytes(item);
      if (remaining < 0 || events.length >= sessionLimits.events) {
        partial = true;
        break;
      }
      events.push(item);
    } catch {
      partial = true;
    }
  }
  return { events, partial: partial || !completed };
}

export async function archiveSession(
  result: ManagedProcessResult,
  envelopeDigest: string,
  capabilities: ExecutionCapabilities,
) {
  try {
    const session = visibleSession(result.stdoutPreview, result.stdoutTruncated);
    const body = canonicalJson({
      version: 'adf.agent-session/v1',
      attemptId: capabilities.attemptId,
      envelopeDigest,
      session,
    });
    const blob = await capabilities.putBlobBytes(Buffer.from(body));
    return { sessionDigest: blob.digest };
  } catch {
    // Optional observations cannot change the task verdict or force redispatch.
    return {};
  }
}
