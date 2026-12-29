import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { release, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  canonicalJson,
  computeCanonicalDigest,
  type ExecStepNode,
  type WorkflowBundle,
} from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import type { PolicyProvider } from './compiler.js';
import { verifyEvalManifest } from './execution/eval-manifest.js';
import { withWorkerConsent } from './execution/isolation.js';
import { declaredTopics } from './host/agent-inputs.js';
import { type MemoryPolicy, memoryPolicy } from './host/memory/policy.js';
import {
  type LocalCodexBinding,
  localCodexCredentials,
  localCodexNotice,
  localLoginVersion,
  localPolicyBinding,
  maxLocalHours,
  withLocalConsentLock,
} from './local-codex.js';
import {
  type AdapterDebugCredentials,
  agentAdapter,
  agentAdapters,
} from './plugins/agent-adapters.js';
import { isEvaluator } from './plugins/evaluators.js';
import type { BlobStore } from './storage/blob-store.js';
import { readBoundedPrivateFile } from './storage/paths.js';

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

export const unisolatedFacts = Object.freeze({
  deployment: 'unisolated',
  isolation: 'none',
  isolationLimits: Object.freeze(['no-os-isolation', 'no-filesystem-boundary']),
} as const);

export const unisolatedNotice =
  'ADF unisolated: Agent and Candidate commands run with the Driver OS user and no OS isolation. Every credential, file and service reachable by that user is exposed to model output, and results are never isolation evidence. Use a dedicated non-root account and an exclusive data directory. ' +
  'Use private development materials only in a dedicated trusted environment. For your own materials, confirm you hold the rights for the intended use. For organizational or third-party materials, obtain the required authorization. This consent grants no data access or transfer rights. Obtain separate permission for executors, models, endpoints, devices, data transfers, archiving and retention.';

/** A local login and a dedicated deployment have separate risk notices. */
export function unisolatedRiskTextVersion(login?: 'current-user'): string {
  const notice = login === 'current-user' ? localCodexNotice : unisolatedNotice;
  return createHash('sha256').update(notice).digest('hex');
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
  /** Binds a local login grant to the owner, directory and reviewed policy bytes. */
  readonly localCodex?: LocalCodexBinding;
  readonly scope: readonly ('agent' | 'candidate')[];
  readonly operator: string;
  readonly riskTextVersion: string;
  readonly hostFingerprint: string;
  readonly acceptedAt: string;
  readonly expiresAt: string;
}

const consentKeys = [
  'localCodex',
  'scope',
  'operator',
  'riskTextVersion',
  'hostFingerprint',
  'acceptedAt',
  'expiresAt',
];
const consentScope = ['agent', 'candidate'];

// Require a private owner directory as well as private, single-link files.
function ownerFile(path: string, limit: number) {
  const uid = process.getuid?.();
  const parent = lstatSync(dirname(path));
  const file = lstatSync(path);
  if (
    !uid ||
    uid !== process.geteuid?.() ||
    !parent.isDirectory() ||
    !file.isFile() ||
    parent.uid !== uid ||
    file.uid !== uid ||
    ((parent.mode | file.mode) & 0o077) !== 0
  )
    throw new Error('Unisolated requires a non-root owner and private policy directory and files');
  return readBoundedPrivateFile(realpathSync(path), limit).toString('utf8');
}

function timestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'))
  );
}

function readUnisolatedConsent(policyPath: string, source: string): UnisolatedDeployment {
  if (ownerFile(policyPath, 1024 * 1024) !== source) throw new Error('Owner policy changed');
  const path = join(dirname(policyPath), 'consent.json');
  const refuse = (reason: string): never => {
    throw new Error(`Invalid unisolated consent: ${reason}`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(ownerFile(path, 8192));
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
  let local: LocalCodexBinding | undefined;
  if (parsed.localCodex !== undefined) {
    const binding = parsed.localCodex;
    if (
      scope.length !== 1 ||
      scope[0] !== 'agent' ||
      operator !== userInfo().username ||
      !record(binding) ||
      Object.keys(binding).length !== 2 ||
      binding.policy !== localPolicyBinding(policyPath, source) ||
      !isDigest(binding.login)
    ) {
      return refuse('local Codex grant does not match this owner, scope or policy');
    }
    local = Object.freeze({ policy: binding.policy, login: binding.login });
  }
  if (parsed.riskTextVersion !== unisolatedRiskTextVersion(local ? 'current-user' : undefined)) {
    return refuse('riskTextVersion does not match the current risk text');
  }
  if (parsed.hostFingerprint !== unisolatedHostFingerprint()) {
    return refuse('hostFingerprint does not match this host');
  }
  const { acceptedAt, expiresAt } = parsed;
  if (
    !timestamp(acceptedAt) ||
    !timestamp(expiresAt) ||
    Date.parse(acceptedAt) >= Date.parse(expiresAt)
  )
    return refuse('expected acceptedAt < expiresAt in UTC');
  if (local && Date.parse(expiresAt) - Date.parse(acceptedAt) > maxLocalHours * 3600000)
    return refuse('local Codex grant exceeds maximum lifetime');
  return Object.freeze({
    ...(local && { localCodex: local }),
    scope: Object.freeze(scope as ('agent' | 'candidate')[]),
    operator,
    riskTextVersion: parsed.riskTextVersion,
    hostFingerprint: parsed.hostFingerprint,
    acceptedAt,
    expiresAt,
  });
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

function readPolicy(path: string, privateOnly = false) {
  let source: string;
  let raw: unknown;
  try {
    source = privateOnly ? ownerFile(path, 1024 * 1024) : readFileSync(path, 'utf8');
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
  return { source, raw, rules };
}

/** Serialize owner file changes with dispatch. Revocation needs neither a live login nor the original policy text. */
export function updateLocalConsent(
  path: string,
  action: LocalCodexBinding | 'revoke',
  persist: () => void,
) {
  const consent = join(dirname(path), 'consent.json');
  ownerFile(action === 'revoke' ? consent : path, action === 'revoke' ? 8192 : 1024 * 1024);
  withLocalConsentLock(path, () => {
    if (action === 'revoke') {
      const grant: unknown = JSON.parse(ownerFile(consent, 8192));
      if (!record(grant) || !record(grant.localCodex) || grant.operator !== userInfo().username)
        throw new Error('No matching local Codex grant in this directory');
    } else {
      const { binding, stableAt } = inspectLocalCodex(path);
      if (
        stableAt > Date.now() ||
        action.policy !== binding.policy ||
        action.login !== binding.login
      )
        throw new Error('Local Codex authorization changed during confirmation');
    }
    persist();
  });
}

// A local login may supply the final message only. Never collect arbitrary workspace paths.
function localCodexNode(node: ExecStepNode) {
  const { outputSpecs, sandbox } = node.config;
  return (
    node.runner.id === 'codex' &&
    sandbox === 'read-only' &&
    record(outputSpecs) &&
    Object.values(outputSpecs).every(spec => record(spec) && spec.fromLastMessage === true)
  );
}

function inspectLocalCodex(path: string) {
  const { source, raw, rules } = readPolicy(path, true);
  if (
    raw.deployment !== 'unisolated' ||
    !rules.some(rule => rule.runner.id === 'codex' && agentAdapter(rule.runner))
  ) {
    throw new Error('Expected an unisolated policy with an explicitly approved Codex node');
  }
  const { codex } = localCodexCredentials(raw.debugCredentials);
  const login = localLoginVersion(path, codex.CODEX_HOME);
  return {
    home: codex.CODEX_HOME,
    proxy: codex.HTTPS_PROXY,
    stableAt: login.stableAt,
    binding: { policy: localPolicyBinding(path, source), login: login.digest },
  };
}

/** Only present a stable version for review. Do not open the login file or delay normal runs. */
export async function prepareLocalCodex(path: string) {
  const initial = inspectLocalCodex(path);
  const wait = initial.stableAt - Date.now();
  if (wait <= 0) return initial;
  if (wait <= 1001) {
    await delay(wait + 1);
    const current = inspectLocalCodex(path);
    if (current.stableAt <= Date.now()) return current;
  }
  throw new Error('Login file has not stabilized. Retry after updates finish.');
}

/** Bind the policy to the exact file text. Only inspection and cancellation may outlive consent. */
export function loadHostPolicy(
  path: string,
  action?: 'status' | 'cancel',
): HostPolicy & { readonly sourceDigest: string } {
  const { source, raw, rules } = readPolicy(path);
  const evaluators = raw.trustedEvaluators as readonly string[] | undefined;
  const memory = raw.memory === undefined ? undefined : memoryPolicy(raw.memory);
  const policyPath = resolve(path);
  const unisolated =
    raw.deployment === 'unisolated' ? readUnisolatedConsent(policyPath, source) : undefined;
  const local = unisolated?.localCodex ? localCodexCredentials(raw.debugCredentials) : undefined;
  const debugCredentials = local ?? readCredentials(raw.debugCredentials);
  const allowsExecutionNode = (node: ExecStepNode, blobs: BlobStore | undefined): boolean => {
    if (node.runner.id === 'builtin:router' && node.runner.version === 1) return true;
    if (!trustedNode(node, rules)) return false;
    if (unisolated) {
      if (isEvaluator(node.runner) && !unisolated.scope.includes('candidate')) return false;
      if (
        agentAdapter(node.runner) &&
        (!unisolated.scope.includes('agent') ||
          (local && !localCodexNode(node)) ||
          node.config.browserLogin ||
          node.config.loginProfile ||
          node.config.archiveSession)
      )
        return false;
    }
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
  const loaded = {
    sourceDigest: computeCanonicalDigest(source),
    policy,
    allowsExecutionNode,
    debugCredentials,
    ...(raw.allowDevelopmentTrajectories === true && {
      allowDevelopmentTrajectories: true as const,
    }),
    ...(memory === undefined ? {} : { memory }),
    ...(unisolated && { unisolated }),
    ...(raw.deployment === 'trusted-only'
      ? {
          trustedOnly: {
            trustedBundles: raw.trustedBundles as readonly string[],
            trustedNode: (node: ExecStepNode) => trustedNode(node, rules),
          },
        }
      : {}),
  };
  if (unisolated) {
    const active = () => {
      const now = Date.now();
      if (now < Date.parse(unisolated.acceptedAt) || now >= Date.parse(unisolated.expiresAt))
        throw new Error('Unisolated consent expired or not yet active');
      if (local) {
        const login = localLoginVersion(policyPath, local.codex.CODEX_HOME);
        if (
          login.digest !== unisolated.localCodex?.login ||
          login.stableAt > Date.parse(unisolated.acceptedAt)
        )
          throw new Error('Local Codex login changed. Review a new policy directory.');
      }
    };
    if (action !== 'status' && action !== 'cancel') active();
    Object.freeze(loaded);
    consentChecks.set(loaded, {
      ...(local && { localPolicy: policyPath }),
      validate() {
        if (
          computeCanonicalDigest(readUnisolatedConsent(policyPath, source)) !==
          computeCanonicalDigest(unisolated)
        )
          throw new Error('Unisolated consent changed');
        active();
      },
    });
  }
  return loaded;
}

// Only a loaded policy can select this deployment. Copies of its public facts
// (including archived consent) cannot authorize a worker.
const consentChecks = new WeakMap<HostPolicy, { validate(): void; localPolicy?: string }>();

export function withWorkerDeployment<T>(policy: HostPolicy, dataDir: string, work: () => T): T {
  if (!policy.unisolated) return withWorkerConsent(undefined, work);
  const consent = consentChecks.get(policy);
  if (!consent) throw new Error('Missing owner consent');
  const check = () => {
    consent.validate();
    pinDeployment(policy, dataDir);
  };
  return withWorkerConsent(
    { selection: policy.unisolated, check, localPolicy: consent.localPolicy },
    work,
  );
}

/** Existing standard v1 directories have no separate deployment record. */
export function deploymentRecord(dataDir: string) {
  const path = join(dataDir, 'deployment.json');
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  return ownerFile(path, 16384);
}

export function pinDeployment(policy: HostPolicy, dataDir: string, initial = false) {
  const path = join(dataDir, 'deployment.json');
  if (!policy.unisolated) {
    if (deploymentRecord(dataDir) !== undefined) throw new Error('Workflow deployment mismatch');
    return;
  }
  const record = canonicalJson({ ...unisolatedFacts, dataDir, consent: policy.unisolated });
  if (initial) {
    if (readdirSync(dataDir).length) throw new Error('Unisolated requires a new run directory');
    writeFileSync(path, record, { flag: 'wx', mode: 0o600, flush: true });
  }
  if (deploymentRecord(dataDir) !== record)
    throw new Error('Workflow deployment or consent changed; use a separate directory');
  return computeCanonicalDigest(record);
}
