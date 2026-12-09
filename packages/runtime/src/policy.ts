import { readFileSync } from 'node:fs';
import { computeCanonicalDigest, type ExecStepNode } from '@adf/kernel';
import type { PolicyProvider } from './compiler.js';
import { verifyEvalManifest } from './execution/eval-manifest.js';

type Credentials = Readonly<Record<string, string>>;

export interface AdapterDebugCredentials {
  readonly codex?: Credentials;
  readonly agy?: Credentials;
}

export type DebugCredentials = AdapterDebugCredentials | Credentials;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function credentialName(adapter: 'codex' | 'agy', name: string): boolean {
  const names =
    adapter === 'codex'
      ? ['CODEX_HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']
      : ['AGY_HOME', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'];
  return names.includes(name) || /^ADF_DEBUG_[A-Z0-9_]+$/.test(name);
}

function scopedCredentials(adapter: 'codex' | 'agy', value: unknown): Credentials {
  if (!record(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        credentialName(adapter, entry[0]) && typeof entry[1] === 'string',
    ),
  );
}

export function normalizeDebugCredentials(input?: DebugCredentials): AdapterDebugCredentials {
  if (!input) {
    return {};
  }
  if (Object.hasOwn(input, 'codex') || Object.hasOwn(input, 'agy')) {
    return {
      codex: scopedCredentials('codex', input.codex),
      agy: scopedCredentials('agy', input.agy),
    };
  }
  // Legacy flat credentials were used by Codex. Never forward them to another adapter.
  return { codex: scopedCredentials('codex', input) };
}

interface TrustedNode {
  readonly runner: { readonly id: string; readonly version: number };
  readonly nodeDigest: string;
}

const digestPattern = /^[0-9a-f]{64}$/;

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && digestPattern.test(value);
}

function validRule(value: unknown): value is TrustedNode {
  return (
    record(value) &&
    Object.keys(value).every(key => ['runner', 'nodeDigest'].includes(key)) &&
    record(value.runner) &&
    Object.keys(value.runner).every(key => ['id', 'version'].includes(key)) &&
    typeof value.runner.id === 'string' &&
    value.runner.id.length > 0 &&
    typeof value.runner.version === 'number' &&
    Number.isSafeInteger(value.runner.version) &&
    value.runner.version > 0 &&
    isDigest(value.nodeDigest)
  );
}

function readCredentials(value: unknown): AdapterDebugCredentials {
  if (value === undefined) {
    return {};
  }
  if (
    !record(value) ||
    !Object.entries(value).every(
      ([adapter, credentials]) =>
        (adapter === 'codex' || adapter === 'agy') &&
        record(credentials) &&
        Object.entries(credentials).every(
          ([name, secret]) => credentialName(adapter, name) && typeof secret === 'string',
        ),
    )
  ) {
    throw new Error('Invalid adapter debug credentials');
  }
  return normalizeDebugCredentials(value as AdapterDebugCredentials);
}

function trustedNode(node: ExecStepNode, rules: readonly TrustedNode[]): boolean {
  return rules.some(
    rule =>
      rule.runner.id === node.runner.id &&
      rule.runner.version === node.runner.version &&
      rule.nodeDigest === computeCanonicalDigest(node),
  );
}

export interface HostPolicy {
  readonly policy: PolicyProvider;
  readonly debugCredentials: AdapterDebugCredentials;
}

/** Exact template bindings include executable, arguments, ports and evaluator manifest digest. */
export function loadHostPolicy(path: string): HostPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Unable to read host policy JSON');
  }
  if (
    !record(raw) ||
    !Object.keys(raw).every(key =>
      ['trustedExecution', 'trustedEvaluators', 'debugCredentials'].includes(key),
    ) ||
    !Array.isArray(raw.trustedExecution) ||
    !raw.trustedExecution.every(validRule) ||
    (raw.trustedEvaluators !== undefined &&
      (!Array.isArray(raw.trustedEvaluators) || !raw.trustedEvaluators.every(isDigest)))
  ) {
    throw new Error('Invalid host execution policy');
  }
  const rules: readonly TrustedNode[] = raw.trustedExecution;
  const evaluators = raw.trustedEvaluators as readonly string[] | undefined;
  const debugCredentials = readCredentials(raw.debugCredentials);
  const policy: PolicyProvider = (facts, nodeId, blobs) => {
    const nodes = Object.values(facts.bundle.graphs)
      .map(graph => graph.nodes[nodeId])
      .filter((node): node is ExecStepNode => node?.kind === 'exec');
    // PolicyProvider addresses nodes by ID, not graph path. A duplicate ID must never
    // let an authorized node grant authority to a different executable in another graph.
    const trusted =
      nodes.length > 0 &&
      nodes.every(node => {
        // The in-process router cannot launch external commands; use the same stable
        // permission policy for it so controlled comparisons include the full trajectory.
        if (node.runner.id === 'builtin:router' && node.runner.version === 1) {
          return true;
        }
        if (!trustedNode(node, rules)) {
          return false;
        }
        if (node.runner.id !== 'shell-evaluator' || evaluators === undefined) {
          return true;
        }
        if (!blobs) {
          return false;
        }
        try {
          const manifest = verifyEvalManifest(blobs, String(node.config.evalSpecDigest));
          return evaluators.includes(manifest.verifierDigest);
        } catch {
          return false;
        }
      });
    return trusted ? { permissionPolicy: { trustedExecution: true } } : {};
  };
  return { policy, debugCredentials };
}
