import {
  type ActionIntent,
  type ArtifactRef,
  type AssetRef,
  type CompiledEnvelope,
  canonicalJson,
  computeCanonicalDigest,
  type ExecStepNode,
  type RunFactsProjection,
  validateBundle,
  type WorkflowBundle,
} from '@adf/kernel';
import {
  computeBindingDigest,
  computeEnvelopeDigest,
  type PluginCompileInput,
  type ResolvedAsset,
  validCompiledEnvelope,
} from '@adf/plugin-sdk';
import { RpcFault } from '@adf/protocol';
import { verifyEvalManifest } from './execution/eval-manifest.js';
import {
  agentIsolationLimits,
  candidateIsolationBackend,
  candidateIsolationLimits,
  requireAgentIsolation,
} from './execution/isolation.js';
import { bindToolchains, type ToolchainOptions } from './plugins/agent-adapters.js';
import type { PluginRegistry } from './plugins/registry.js';
import type { BlobStore } from './storage/blob-store.js';

export type CompileIntent = Extract<ActionIntent, { kind: 'compile' }>;
export type CompilePolicy = Pick<
  PluginCompileInput,
  'logicalWorkspaceSpec' | 'permissionPolicy' | 'frozenToolchainFacts'
>;
export type PolicyProvider = (
  facts: RunFactsProjection,
  nodeId: string,
  blobs?: BlobStore,
) => CompilePolicy;

/**
 * A single trusted execution request. It carries execution ports and bindings,
 * not a graph or a next-node decision. The host builds it after admission.
 */
type StepCompilation = Pick<CompileIntent, 'runner' | 'config' | 'bindings' | 'bindingDigest'>;

export interface ExecutionCompileRequest {
  readonly nodeId: string;
  readonly step: StepCompilation;
  readonly node: Pick<ExecStepNode, 'outputs' | 'outcomes' | 'writeScope'>;
  readonly baseline: Pick<
    RunFactsProjection['baseline'],
    'runMode' | 'parameters' | 'repositories'
  >;
}

/**
 * Isolation facts frozen into a Debug envelope. `isolationLimits` states what the
 * selected deployment does not provide, so no downstream report can present an
 * unisolated run as isolation evidence.
 */
function agentIsolationFacts(): Readonly<Record<string, string>> {
  const backend = requireAgentIsolation();
  const limits = agentIsolationLimits(backend);
  return {
    agentIsolation: backend,
    ...(limits.length === 0 ? {} : { isolationLimits: limits.join(',') }),
  };
}

function candidateIsolationFacts(): Readonly<Record<string, string>> {
  const limits = candidateIsolationLimits();
  return {
    candidateIsolation: candidateIsolationBackend(),
    ...(limits.length === 0 ? {} : { isolationLimits: limits.join(',') }),
  };
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

export function assetRefs(value: unknown): AssetRef[] {
  if (value === null || typeof value !== 'object') {
    return [];
  }
  if (
    'id' in value &&
    typeof value.id === 'string' &&
    'version' in value &&
    typeof value.version === 'number' &&
    'digest' in value &&
    typeof value.digest === 'string'
  ) {
    return [value as AssetRef];
  }
  return Object.values(value).flatMap(assetRefs);
}

export interface CompilerOptions {
  readonly policy?: PolicyProvider;
  readonly gitVerifier?: (ref: ArtifactRef) => void;
  readonly toolchains?: Readonly<Record<string, ToolchainOptions>>;
}

export class Compiler {
  readonly toolchain: ReturnType<typeof bindToolchains>;
  private readonly policy: PolicyProvider;
  private readonly gitVerifier: CompilerOptions['gitVerifier'];

  constructor(
    readonly registry: PluginRegistry,
    private readonly blobs: BlobStore,
    options: CompilerOptions = {},
  ) {
    this.policy = options.policy ?? (() => ({}));
    this.gitVerifier = options.gitVerifier;
    this.toolchain = bindToolchains(options.toolchains);
  }

  validateBundle(bundle: WorkflowBundle): void {
    const validation = validateBundle(bundle);
    if (!validation.valid) {
      throw new RpcFault('validation_failed', 'Invalid bundle', {
        diagnostics: validation.diagnostics,
      });
    }
    for (const graph of Object.values(bundle.graphs)) {
      for (const node of Object.values(graph.nodes)) {
        if (node.kind === 'exec') {
          const plugin = this.registry.get(node.runner);
          const diagnostics = plugin.validateConfig(node.config, { node });
          if (diagnostics.length) {
            throw new RpcFault('validation_failed', 'Invalid plugin configuration', {
              diagnostics,
            });
          }
          this.validateAssets(node.config);
          if (plugin.evaluation) {
            try {
              verifyEvalManifest(this.blobs, String(node.config.evalSpecDigest));
            } catch (error) {
              throw new RpcFault('validation_failed', String(error));
            }
          }
        } else if (node.kind === 'gate' && node.checklistRef) {
          this.validateAssets(node.checklistRef);
        }
      }
    }
  }

  verifyArtifact(ref: ArtifactRef): void {
    if (ref.kind === 'git-ref') {
      if (!this.gitVerifier) {
        throw new RpcFault('capability_not_supported', 'Git storage unavailable');
      }
      this.gitVerifier(ref);
      return;
    }
    const bytes = this.blobs.read(ref.digest);
    if (ref.evalReport && bytes.toString('utf8') !== canonicalJson(ref.evalReport)) {
      throw new RpcFault('blob_digest_mismatch', 'Evaluation report mismatch');
    }
    if (ref.evalReport) {
      this.blobs.read(ref.evalReport.evalSpecDigest);
      if (ref.evalReport.diagnosticsRef) {
        this.blobs.read(ref.evalReport.diagnosticsRef.digest);
      }
    }
  }

  private validateAssets(config: unknown): void {
    try {
      this.resolveAssets(config);
    } catch (error) {
      throw new RpcFault('validation_failed', 'Asset not readable', {
        diagnostics: [String(error)],
      });
    }
  }

  private resolveAssets(config: unknown): Record<string, ResolvedAsset> {
    return Object.fromEntries(
      assetRefs(config).map(ref => [
        `${ref.id}@${ref.version}@${ref.digest}`,
        {
          ref,
          content: new TextDecoder('utf-8', { fatal: true }).decode(this.blobs.read(ref.digest)),
        },
      ]),
    );
  }

  compile(facts: RunFactsProjection, intent: CompileIntent): CompiledEnvelope {
    const attempt = facts.attempts[intent.attemptId]!;
    const frame = facts.frames[attempt.frameInstanceId]!;
    const node = facts.bundle.graphs[frame.graphDigest]!.nodes[attempt.nodeId];
    if (node?.kind !== 'exec') {
      throw new Error('Compile intent without exec node');
    }
    return this.compileExecution(
      { nodeId: attempt.nodeId, step: intent, node, baseline: facts.baseline },
      () => this.policy(facts, attempt.nodeId, this.blobs),
    );
  }

  /** Compile an admitted step with policy supplied by the host. */
  compileExecution(
    { nodeId, step, node, baseline }: ExecutionCompileRequest,
    admittedPolicy: CompilePolicy | (() => CompilePolicy),
  ): CompiledEnvelope {
    for (const binding of step.bindings) {
      this.verifyArtifact(binding.ref);
    }
    const { logicalWorkspaceSpec, permissionPolicy, frozenToolchainFacts } =
      typeof admittedPolicy === 'function' ? admittedPolicy() : admittedPolicy;
    const policy: CompilePolicy = {
      ...(logicalWorkspaceSpec === undefined
        ? {}
        : {
            logicalWorkspaceSpec: structuredClone(logicalWorkspaceSpec),
          }),
      ...(permissionPolicy === undefined
        ? {}
        : { permissionPolicy: structuredClone(permissionPolicy) }),
      ...(frozenToolchainFacts === undefined
        ? {}
        : { frozenToolchainFacts: structuredClone(frozenToolchainFacts) }),
    };
    const adapter = this.toolchain(step.runner);
    const debug = baseline.runMode === 'debug';
    const toolchain = adapter
      ? {
          ...policy.frozenToolchainFacts,
          ...(debug ? agentIsolationFacts() : {}),
          ...adapter.probe(step.config.executable, debug),
        }
      : policy.frozenToolchainFacts;
    const input: PluginCompileInput = {
      runMode: baseline.runMode,
      nodeId,
      runner: step.runner,
      config: step.config,
      parameters: baseline.parameters,
      bindings: step.bindings,
      bindingDigest: step.bindingDigest,
      outputsSpec: node.outputs,
      outcomes: node.outcomes,
      ...(node.writeScope === undefined ? {} : { writeScope: node.writeScope }),
      ...(baseline.repositories === undefined ? {} : { repositories: baseline.repositories }),
      resolvedAssets: { ...this.resolveAssets(step.config), ...this.resolveAssets(policy) },
      ...(policy.logicalWorkspaceSpec === undefined
        ? {}
        : { logicalWorkspaceSpec: policy.logicalWorkspaceSpec }),
      ...(policy.permissionPolicy === undefined
        ? {}
        : { permissionPolicy: policy.permissionPolicy }),
      ...(toolchain === undefined ? {} : { frozenToolchainFacts: toolchain }),
    };
    const plugin = this.registry.get(step.runner);
    const manifest = plugin.evaluation
      ? verifyEvalManifest(this.blobs, String(step.config.evalSpecDigest))
      : undefined;
    const compiledInput = manifest
      ? {
          ...input,
          frozenToolchainFacts: {
            ...input.frozenToolchainFacts,
            ...plugin.evaluation?.probe?.(manifest),
            ...candidateIsolationFacts(),
          },
        }
      : input;
    const envelope = plugin.compile(freeze(structuredClone(compiledInput)));
    if (
      !validCompiledEnvelope(envelope) ||
      computeCanonicalDigest(envelope.plugin) !== computeCanonicalDigest(step.runner) ||
      computeBindingDigest(envelope.inputs) !== step.bindingDigest ||
      computeEnvelopeDigest(envelope) !== envelope.envelopeDigest
    ) {
      throw new Error('Invalid compiled envelope');
    }
    for (const ref of [
      ...(envelope.promptRef === undefined ? [] : [envelope.promptRef]),
      ...(envelope.skills ?? []),
      ...(envelope.memories ?? []),
    ]) {
      this.blobs.verify(ref.digest);
    }
    return freeze(structuredClone(envelope));
  }
}
