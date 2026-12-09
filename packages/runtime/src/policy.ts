import { readFileSync } from 'node:fs';
import { computeCanonicalDigest, type ExecStepNode, type WorkflowBundle } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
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

export interface TrustedOnlyPolicy {
  readonly trustedBundles: readonly string[];
  readonly trustedNode: (node: ExecStepNode) => boolean;
}

export const trustedOnlyNotice =
  'ADF trusted-only: approved deterministic workflows only; shell tools run with the Driver OS user, not Attempt OS isolation. Use a dedicated data directory and do not expose secrets or host management sockets.';

function dataPort(port: { readonly kind: string }): boolean {
  return ['text', 'json', 'file'].includes(port.kind);
}

// Only fixed data-file operations are supported in this deployment. Exact digest
// approval does not turn an arbitrary executable into a safe host tool.
function deterministicShell(node: ExecStepNode): boolean {
  const { executable, args, inputFiles, outputSpecs } = node.config;
  if (!Array.isArray(args) || !record(inputFiles) || !record(outputSpecs)) {
    return false;
  }
  const inputs = Object.entries(inputFiles);
  const outputs = Object.entries(outputSpecs);
  const safeName = (value: unknown): value is string =>
    typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
  if (
    inputs.length !== 1 ||
    !Object.keys(node.inputs).every(port => Object.hasOwn(inputFiles, port)) ||
    !safeName(inputs[0]?.[1]) ||
    !node.inputs[inputs[0]![0]]?.required
  ) {
    return false;
  }
  const [inputPort, inputPath] = inputs[0]!;
  const inputArg = `{{input.${inputPort}}}`;
  if (executable === '/bin/cp' || executable === '/usr/bin/cp') {
    const output = outputs[0];
    return (
      outputs.length === 1 &&
      output !== undefined &&
      record(output[1]) &&
      safeName(output[1].relativePath) &&
      inputPath !== output[1].relativePath &&
      args.length === 2 &&
      args[0] === inputArg &&
      args[1] === `{{output.${output[0]}}}`
    );
  }
  return (
    (executable === '/bin/test' || executable === '/usr/bin/test') &&
    outputs.length === 0 &&
    Object.keys(node.outputs).length === 0 &&
    args.length === 2 &&
    (args[0] === '-f' || args[0] === '-s') &&
    args[1] === inputArg
  );
}

export function assertTrustedOnlyBundle(policy: TrustedOnlyPolicy, bundle: WorkflowBundle): void {
  const refuse = (reason: string): never => {
    throw new RpcFault('validation_failed', `trusted-only: ${reason}`);
  };
  if (!policy.trustedBundles.includes(bundle.bundleDigest)) {
    refuse('bundle digest is not approved by the host');
  }
  for (const graph of Object.values(bundle.graphs)) {
    if (
      !Object.values(graph.inputs).every(dataPort) ||
      !Object.values(graph.outcomes).every(outcome =>
        Object.values(outcome.outputs).every(dataPort),
      )
    ) {
      refuse('only data artifacts are supported');
    }
    for (const node of Object.values(graph.nodes)) {
      if (
        node.kind === 'gate' &&
        (!Object.values(node.inputs).every(dataPort) ||
          (node.rejectFeedbackOutput && !dataPort(node.rejectFeedbackOutput.spec)))
      ) {
        refuse('only data artifacts are supported');
      }
      if (node.kind !== 'exec') continue;
      if (
        !Object.values(node.inputs).every(dataPort) ||
        !Object.values(node.outputs).every(dataPort)
      ) {
        refuse('only data artifacts are supported');
      }
      if (node.runner.id === 'builtin:router' && node.runner.version === 1) continue;
      if (
        node.runner.id !== 'shell-exec' ||
        node.runner.version !== 1 ||
        !policy.trustedNode(node) ||
        !deterministicShell(node)
      ) {
        refuse('runner or command is not an approved deterministic host operation');
      }
    }
  }
}

export interface HostPolicy {
  readonly policy: PolicyProvider;
  readonly debugCredentials: AdapterDebugCredentials;
  readonly trustedOnly?: TrustedOnlyPolicy;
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
      [
        'trustedExecution',
        'trustedEvaluators',
        'debugCredentials',
        'deployment',
        'trustedBundles',
      ].includes(key),
    ) ||
    (raw.deployment !== undefined &&
      raw.deployment !== 'standard' &&
      raw.deployment !== 'trusted-only') ||
    (raw.deployment === 'trusted-only'
      ? !Array.isArray(raw.trustedBundles) || !raw.trustedBundles.every(isDigest)
      : raw.trustedBundles !== undefined) ||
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
  return {
    policy,
    debugCredentials,
    ...(raw.deployment === 'trusted-only'
      ? {
          trustedOnly: {
            trustedBundles: raw.trustedBundles as readonly string[],
            trustedNode: (node: ExecStepNode) => trustedNode(node, rules),
          },
        }
      : {}),
  };
}
