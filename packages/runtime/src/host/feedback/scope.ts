/** Shared by the two consumers of verified development feedback. */
export interface FeedbackPolicy {
  readonly project: string;
  readonly topics: readonly string[];
  /** Only the named verifier annotations may become evidence. */
  readonly strategyMetrics?: readonly string[];
}

export const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key))
  );
}

export function memoryName(name: unknown): name is string {
  return typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(name);
}

export function memoryTopics(value: unknown, allowed?: readonly string[]): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 64 ||
    new Set(value).size !== value.length ||
    !value.every(topic => memoryName(topic) && (!allowed || allowed.includes(topic)))
  ) {
    throw new Error('Invalid or unauthorized memory topics');
  }
  return [...value].sort();
}

export function strategyIds(value: unknown, allowed?: readonly string[]): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 12 ||
    new Set(value).size !== value.length ||
    !value.every(
      id =>
        typeof id === 'string' &&
        /^[a-z][a-z0-9-]{0,47}$/.test(id) &&
        (!allowed || allowed.includes(id)),
    )
  ) {
    throw new Error('Invalid or unauthorized memory strategy metrics');
  }
  return [...value].sort();
}
