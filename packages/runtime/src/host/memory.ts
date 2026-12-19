import type { MemoryObserver } from './memory/events.js';
import type { MemoryPolicy } from './memory/policy.js';
import { ProjectMemory } from './memory/project.js';

export interface MemoryScope {
  readonly project: string;
  readonly workflow: string;
  readonly role: string;
}

/** Owner-approved projection only. Never pass raw logs, credentials or holdout data. */
export interface DevelopmentEvidence extends MemoryScope {
  readonly partition: 'development';
  readonly runId: string;
  readonly reportDigest: string;
  readonly fact: string;
}

export interface MemoryQuery extends MemoryScope {
  readonly query: string;
  readonly limit: number;
}

export interface MemoryRecord {
  /** A semantic hit can rank a document without supplying any model text to the agent. */
  readonly rankOnly?: boolean;
  readonly text: string;
  readonly sources: readonly string[];
  readonly uncertainty: 'low' | 'medium' | 'high' | 'unknown';
}

export interface MemoryProvider {
  /** Stable identity of backend, collection and retrieval policy. No secrets. */
  readonly id: string;
  retain(evidence: DevelopmentEvidence, documentId: string): Promise<void>;
  recall(query: MemoryQuery): Promise<readonly MemoryRecord[]>;
}

/** Open the owner's project. All workflows use the same frozen-run and feedback contracts. */
export const MemoryHost = {
  open(owner: MemoryPolicy, provider?: MemoryProvider, observer?: MemoryObserver) {
    return new ProjectMemory(owner, provider, observer);
  },
};
