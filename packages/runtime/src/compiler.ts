import { realpathSync } from 'node:fs';
import {
  type ActionIntent,
  type ArtifactRef,
  type AssetRef,
  type CompiledEnvelope,
  canonicalJson,
  computeCanonicalDigest,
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
import { AgyVersionProbe, TrustedAgyExecutables } from './execution/agy-toolchain.js';
import { probeCodex, TrustedCodexExecutables } from './execution/codex-toolchain.js';
import { verifyEvalManifest } from './execution/eval-manifest.js';
import { hostPython } from './execution/host-tools.js';
import {
  agentIsolationLimits,
  candidateIsolationBackend,
  candidateIsolationLimits,
  requireAgentIsolation,
} from './execution/isolation.js';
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

export class Compiler {
  readonly trustedCodexExecutables: TrustedCodexExecutables;
  readonly trustedAgyExecutables: TrustedAgyExecutables;
  readonly agyVersionProbe = new AgyVersionProbe();
  readonly agyReadRoots: readonly string[];

  constructor(
    readonly registry: PluginRegistry,
    private readonly blobs: BlobStore,
    private readonly policy: PolicyProvider = () => ({}),
    private readonly gitVerifier?: (ref: ArtifactRef) => void,
    trustedCodexExecutables?: readonly string[],
    allowSystemCodex = true,
    trustedAgyExecutables?: readonly string[],
    allowReadRoots: readonly string[] = [],
  ) {
    this.trustedCodexExecutables = new TrustedCodexExecutables(
      trustedCodexExecutables,
      allowSystemCodex,
    );
    this.trustedAgyExecutables = new TrustedAgyExecutables(trustedAgyExecutables);
    this.agyReadRoots = allowReadRoots.map(root => realpathSync(root)).sort();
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
          const diagnostics = this.registry.get(node.runner).validateConfig(node.config, { node });
          if (diagnostics.length) {
            throw new RpcFault('validation_failed', 'Invalid plugin configuration', {
              diagnostics,
            });
          }
          this.validateAssets(node.config);
          if (node.runner.id === 'shell-evaluator') {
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
    for (const binding of intent.bindings) {
      this.verifyArtifact(binding.ref);
    }
    const { logicalWorkspaceSpec, permissionPolicy, frozenToolchainFacts } = this.policy(
      facts,
      attempt.nodeId,
      this.blobs,
    );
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
    const input: PluginCompileInput = {
      runMode: facts.baseline.runMode,
      nodeId: attempt.nodeId,
      runner: intent.runner,
      config: intent.config,
      parameters: facts.baseline.parameters,
      bindings: intent.bindings,
      bindingDigest: intent.bindingDigest,
      outputsSpec: node.outputs,
      outcomes: node.outcomes,
      ...(node.writeScope === undefined ? {} : { writeScope: node.writeScope }),
      ...(facts.baseline.repositories === undefined
        ? {}
        : { repositories: facts.baseline.repositories }),
      resolvedAssets: { ...this.resolveAssets(intent.config), ...this.resolveAssets(policy) },
      ...(policy.logicalWorkspaceSpec === undefined
        ? {}
        : { logicalWorkspaceSpec: policy.logicalWorkspaceSpec }),
      ...(policy.permissionPolicy === undefined
        ? {}
        : { permissionPolicy: policy.permissionPolicy }),
      ...(intent.runner.id === 'codex'
        ? {
            frozenToolchainFacts: {
              ...policy.frozenToolchainFacts,
              ...(facts.baseline.runMode === 'debug' ? agentIsolationFacts() : {}),
              ...probeCodex(
                this.trustedCodexExecutables.resolve(intent.config.executable),
                facts.baseline.runMode === 'debug',
              ),
            },
          }
        : intent.runner.id === 'agy'
          ? {
              frozenToolchainFacts: {
                ...policy.frozenToolchainFacts,
                ...(facts.baseline.runMode === 'debug' ? agentIsolationFacts() : {}),
                ...this.agyVersionProbe.probe(
                  this.trustedAgyExecutables.resolve(intent.config.executable),
                  facts.baseline.runMode === 'debug',
                ),
                agyReadRoots: JSON.stringify(this.agyReadRoots),
              },
            }
          : policy.frozenToolchainFacts === undefined
            ? {}
            : { frozenToolchainFacts: policy.frozenToolchainFacts }),
    };
    const manifest =
      intent.runner.id === 'shell-evaluator'
        ? verifyEvalManifest(this.blobs, String(intent.config.evalSpecDigest))
        : undefined;
    const compiledInput = manifest
      ? {
          ...input,
          frozenToolchainFacts: {
            ...input.frozenToolchainFacts,
            ...candidateIsolationFacts(),
            ...(manifest.toolchain.verifierExecutable === undefined
              ? { verifierExecutable: hostPython() }
              : {}),
          },
        }
      : input;
    const envelope = this.registry
      .get(intent.runner)
      .compile(freeze(structuredClone(compiledInput)));
    if (
      !validCompiledEnvelope(envelope) ||
      computeCanonicalDigest(envelope.plugin) !== computeCanonicalDigest(intent.runner) ||
      computeBindingDigest(envelope.inputs) !== intent.bindingDigest ||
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
