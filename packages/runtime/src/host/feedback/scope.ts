/** Shared by the two consumers of verified development feedback. */
export interface FeedbackPolicy {
  readonly project: string;
  readonly sources?: readonly SourceGrant[];
  readonly context?: FeedbackContextPolicy;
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

export function validText(text: unknown, limit: number): text is string {
  return (
    typeof text === 'string' &&
    !!text.trim() &&
    !text.includes('\0') &&
    Buffer.byteLength(text) <= limit
  );
}

export const validProposal = (text: unknown): text is string => validText(text, 1024);

/** Opt in only to fields the owner has reviewed for reuse and (if enabled) export. */
export interface FeedbackContextPolicy {
  readonly includeStrategy?: true;
  readonly metrics?: readonly string[];
}

export function contextPolicy(value: unknown): FeedbackContextPolicy {
  if (
    !fields(value, ['includeStrategy', 'metrics']) ||
    (value.includeStrategy !== undefined && value.includeStrategy !== true) ||
    (value.includeStrategy === undefined && value.metrics === undefined)
  )
    throw new Error('Invalid memory context policy');
  const metrics = value.metrics;
  if (
    metrics !== undefined &&
    (!Array.isArray(metrics) ||
      !metrics.length ||
      metrics.length > 8 ||
      new Set(metrics).size !== metrics.length ||
      !metrics.every(key => typeof key === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(key)))
  )
    throw new Error('Invalid memory context metrics');
  return {
    ...(value.includeStrategy ? { includeStrategy: true } : {}),
    ...(metrics ? { metrics: [...metrics].sort() } : {}),
  };
}

/** Approval to reuse selected output ports within one workflow and receiving role. */
export interface SourceGrant {
  readonly workflow: string;
  readonly role: string;
  readonly ports: readonly string[];
  /** Allow a short, verifier-selected failure example in the local startup catalog. */
  readonly includeCounterexample?: true;
  /** Explicitly authorize global context and strategyMetrics for this workflow and role. */
  readonly includeEvaluation?: true;
}

export function sourcePorts(value: unknown, allowed?: readonly string[]): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 8 ||
    new Set(value).size !== value.length ||
    !value.every(
      port =>
        typeof port === 'string' &&
        /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(port) &&
        (!allowed || allowed.includes(port)),
    )
  ) {
    throw new Error('Invalid or unauthorized memory sources');
  }
  return [...value].sort();
}

export function sourceGrants(value: unknown): SourceGrant[] {
  if (!Array.isArray(value) || !value.length || value.length > 64)
    throw new Error('Invalid memory source policy');
  const seen = new Set<string>();
  return value.map(grant => {
    if (
      !fields(grant, ['workflow', 'role', 'ports', 'includeCounterexample', 'includeEvaluation']) ||
      (grant.includeCounterexample !== undefined && grant.includeCounterexample !== true) ||
      (grant.includeEvaluation !== undefined && grant.includeEvaluation !== true) ||
      !memoryName(grant.workflow) ||
      !memoryName(grant.role)
    )
      throw new Error('Invalid memory source policy');
    const { workflow, role } = grant;
    const key = JSON.stringify([workflow, role]);
    if (seen.has(key)) throw new Error('Duplicate memory source grant');
    seen.add(key);
    return {
      workflow,
      role,
      ports: sourcePorts(grant.ports),
      ...(grant.includeCounterexample && { includeCounterexample: true as const }),
      ...(grant.includeEvaluation && { includeEvaluation: true as const }),
    };
  });
}

export function sourceGrant(owner: FeedbackPolicy, workflow: string, role: string) {
  return owner.sources?.find(grant => grant.workflow === workflow && grant.role === role);
}

export function grantedPorts(owner: FeedbackPolicy, workflow: string, role: string) {
  return sourceGrant(owner, workflow, role)?.ports ?? [];
}

// Require an explicit evaluation opt-in for this workflow and role; port grants alone do not expose context/strategyMetrics.
export function evaluationGrants(owner: FeedbackPolicy, workflow: string, role: string) {
  if (!sourceGrant(owner, workflow, role)?.includeEvaluation) return {};
  const { context, strategyMetrics } = owner;
  return { ...(context && { context }), ...(strategyMetrics && { strategyMetrics }) };
}
