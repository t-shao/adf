import { canonicalJson } from '@adf/kernel';

/** Optional, untrusted observations. Tool payloads, environment and private model events
 * have no representation here. The ordered list belongs to a single producer attempt. */
export type SessionEvent =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'command'; readonly exitCode: number | null }
  | { readonly kind: 'tool' | 'edit'; readonly succeeded: boolean };

export interface AgentSession {
  readonly events: readonly SessionEvent[];
  readonly partial: boolean;
}

export const sessionLimits = { events: 100, bytes: 32 * 1024 } as const;

export function eventBytes(event: SessionEvent): number {
  return Buffer.byteLength(canonicalJson(event));
}

/** Revalidate the projection on read. Unknown plugin fields never reach an archive viewer. */
export function isAgentSession(value: unknown): value is AgentSession {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 2 ||
    !('partial' in value) ||
    typeof value.partial !== 'boolean' ||
    !('events' in value) ||
    !Array.isArray(value.events) ||
    value.events.length > sessionLimits.events
  )
    return false;
  let total = 0;
  for (const item of value.events) {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 2) return false;
    switch (item.kind) {
      case 'message':
        if (typeof item.text !== 'string') return false;
        break;
      case 'command':
        if (item.exitCode !== null && !Number.isSafeInteger(item.exitCode)) return false;
        break;
      case 'tool':
      case 'edit':
        if (typeof item.succeeded !== 'boolean') return false;
        break;
      default:
        return false;
    }
    total += eventBytes(item);
  }
  return total <= sessionLimits.bytes;
}
