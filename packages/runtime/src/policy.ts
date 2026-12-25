import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import { computeCanonicalDigest, type ExecStepNode, type WorkflowBundle } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import type { PolicyProvider } from './compiler.js';
import { verifyEvalManifest } from './execution/eval-manifest.js';
import { declaredTopics } from './host/agent-inputs.js';
import { type MemoryPolicy, memoryPolicy } from './host/memory/policy.js';
import { type AdapterDebugCredentials, agentAdapters } from './plugins/agent-adapters.js';
import { isEvaluator } from './plugins/evaluators.js';
import type { BlobStore } from './storage/blob-store.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function credentialName(scope: string, name: string): boolean {
  const adapter = agentAdapters.find(agent => agent.scope === scope);
  return (
    !!adapter && (adapter.credentialNames.includes(name) || /^ADF_DEBUG_[A-Z0-9_]+$/.test(name))
  );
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
        agentAdapters.some(agent => agent.scope === adapter) &&
        record(credentials) &&
        Object.entries(credentials).every(
          ([name, secret]) => credentialName(adapter, name) && typeof secret === 'string',
        ),
    )
  ) {
    throw new Error('Invalid adapter debug credentials');
  }
  return value as AdapterDebugCredentials;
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

export const unisolatedNotice =
  'ADF unisolated: Agent and Candidate commands run with the Driver OS user and no OS isolation. Every credential, file and service reachable by that user is exposed to model output, and results are never isolation evidence. Use a dedicated non-root account and an exclusive data directory.';

/** Digest of the consent text above; a consent file must name this exact version. */
export function unisolatedRiskTextVersion(): string {
  return createHash('sha256').update(unisolatedNotice).digest('hex');
}

/** Binds a consent file to this platform, kernel and machine identity. */
export function unisolatedHostFingerprint(): string {
  let machine = '';
  try {
    machine = readFileSync('/etc/machine-id', 'utf8').trim();
  } catch {
    machine = '';
  }
  return createHash('sha256')
    .update([process.platform, release(), machine].join('\u0000'))
    .digest('hex');
}

/** Owner-signed consent for execution without OS isolation. */
export interface UnisolatedDeployment {
  readonly scope: readonly ('agent' | 'candidate')[];
  readonly operator: string;
  readonly riskTextVersion: string;
  readonly hostFingerprint: string;
  readonly acceptedAt?: string;
}

const consentKeys = ['scope', 'operator', 'riskTextVersion', 'hostFingerprint', 'acceptedAt'];
const consentScope = ['agent', 'candidate'];

function readUnisolatedConsent(path: string): UnisolatedDeployment {
  const refuse = (reason: string): never => {
    throw new Error(`Invalid unisolated consent: ${reason}`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return refuse(`unreadable ${path}`);
  }
  if (!record(parsed) || !Object.keys(parsed).every(key => consentKeys.includes(key))) {
    return refuse('unexpected or missing fields');
  }
  const scope: unknown = parsed.scope;
  if (!Array.isArray(scope) || scope.length === 0) {
    return refuse('scope must list the approved capabilities');
  }
  if (!scope.every(entry => typeof entry === 'string' && consentScope.includes(entry))) {
    return refuse('scope must be a subset of ["agent","candidate"]');
  }
  if (new Set(scope).size !== scope.length) {
    return refuse('scope must not repeat a capability');
  }
  const operator: unknown = parsed.operator;
  if (typeof operator !== 'string' || operator.trim().length === 0 || operator.length > 200) {
    return refuse('operator must be a non-empty string of at most 200 characters');
  }
  if (parsed.riskTextVersion !== unisolatedRiskTextVersion()) {
    return refuse('riskTextVersion does not match the current risk text');
  }
  if (parsed.hostFingerprint !== unisolatedHostFingerprint()) {
    return refuse('hostFingerprint does not match this host');
  }
  const acceptedAt: unknown = parsed.acceptedAt;
  if (acceptedAt !== undefined && typeof acceptedAt !== 'string') {
    return refuse('acceptedAt must be a string when present');
  }
  return {
    scope: scope as ('agent' | 'candidate')[],
    operator,
    riskTextVersion: parsed.riskTextVersion,
    hostFingerprint: parsed.hostFingerprint,
    ...(acceptedAt === undefined ? {} : { acceptedAt }),
  };
}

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
  readonly memory?: MemoryPolicy;
  readonly policy: PolicyProvider;
  readonly allowsExecutionNode?: (node: ExecStepNode, blobs: BlobStore | undefined) => boolean;
  readonly debugCredentials: AdapterDebugCredentials;
  readonly allowDevelopmentTrajectories?: true;
  readonly trustedOnly?: TrustedOnlyPolicy;
  readonly unisolated?: UnisolatedDeployment;
}

/** Exact template bindings include executable, arguments, ports and evaluator manifest digest. */
export type Deployment = 'trusted-only' | 'unisolated';

/** Deployment a loaded owner policy selects; `standard` keeps the accepted contract. */
export function deploymentOf(policy: HostPolicy): 'standard' | Deployment {
  if (policy.unisolated !== undefined) return 'unisolated';
  if (policy.trustedOnly !== undefined) return 'trusted-only';
  return 'standard';
}

/** Bind the host policy to the exact file text used for validation, without reopening it. */
export function loadHostPolicy(path: string): HostPolicy & { readonly sourceDigest: string } {
  let source: string;
  let raw: unknown;
  try {
    source = readFileSync(path, 'utf8');
    raw = JSON.parse(source);
  } catch {
    throw new Error('Unable to read host policy JSON');
  }
  if (
    !record(raw) ||
    !Object.keys(raw).every(key =>
      [
        'trustedExecution',
        'allowDevelopmentTrajectories',
        'trustedEvaluators',
        'debugCredentials',
        'deployment',
        'trustedBundles',
        'memory',
      ].includes(key),
    ) ||
    (raw.allowDevelopmentTrajectories !== undefined &&
      (raw.allowDevelopmentTrajectories !== true ||
        (raw.deployment ?? 'standard') !== 'standard')) ||
    (raw.deployment !== undefined &&
      raw.deployment !== 'standard' &&
      raw.deployment !== 'trusted-only' &&
      raw.deployment !== 'unisolated') ||
    (raw.deployment === 'trusted-only'
      ? !Array.isArray(raw.trustedBundles) || !raw.trustedBundles.every(isDigest)
      : raw.trustedBundles !== undefined) ||
    (raw.memory !== undefined && raw.deployment !== undefined && raw.deployment !== 'standard') ||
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
  const memory = raw.memory === undefined ? undefined : memoryPolicy(raw.memory);
  const unisolated =
    raw.deployment === 'unisolated'
      ? readUnisolatedConsent(join(dirname(path), 'consent.json'))
      : undefined;
  const allowsExecutionNode = (node: ExecStepNode, blobs: BlobStore | undefined): boolean => {
    if (node.runner.id === 'builtin:router' && node.runner.version === 1) return true;
    if (!trustedNode(node, rules)) return false;
    if (node.config.trajectory !== undefined && raw.allowDevelopmentTrajectories !== true)
      return false;
    if (node.config.memory !== undefined) {
      if (!memory) return false;
      try {
        declaredTopics(node, memory.topics);
      } catch {
        return false;
      }
    }
    if (evaluators === undefined) return true;
    if (
      !isEvaluator(node.runner) &&
      !Object.values(node.outputs).some(port => port.kind === 'eval-report')
    )
      return true;
    if (!blobs) return false;
    try {
      const manifest = verifyEvalManifest(blobs, String(node.config.evalSpecDigest));
      return evaluators.includes(manifest.verifierDigest);
    } catch {
      return false;
    }
  };
  const policy: PolicyProvider = (facts, nodeId, blobs) => {
    const nodes = Object.values(facts.bundle.graphs)
      .map(graph => graph.nodes[nodeId])
      .filter((node): node is ExecStepNode => node?.kind === 'exec');
    // A same-named node in another graph must never borrow a different node's authority.
    const trusted = nodes.length > 0 && nodes.every(node => allowsExecutionNode(node, blobs));
    return trusted ? { permissionPolicy: { trustedExecution: true } } : {};
  };
  return {
    sourceDigest: computeCanonicalDigest(source),
    policy,
    allowsExecutionNode,
    debugCredentials,
    ...(raw.allowDevelopmentTrajectories === true && {
      allowDevelopmentTrajectories: true as const,
    }),
    ...(memory === undefined ? {} : { memory }),
    ...(unisolated === undefined ? {} : { unisolated }),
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
