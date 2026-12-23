import type {
  ArtifactPointer,
  ArtifactRef,
  AssetRef,
  Attempt,
  AttemptAttribution,
  Binding,
  CompiledEnvelope,
  EvaluationReportPayload,
  ExecStepNode,
  PortSpec,
  RepoBaseline,
} from '@adf/kernel';

export interface ResolvedAsset {
  readonly ref: AssetRef;
  /** 经 Runtime 按 ref.digest 校验通过后的不可变正文（UTF-8 文本或规范 JSON） */
  readonly content: string;
}

export interface PluginConfigValidationContext {
  readonly node: ExecStepNode;
}

export interface PluginDiagnostic {
  readonly code: string;
  readonly path?: string;
  readonly message: string;
}

/** 严格语义冻结输入：不含 runId、attemptId、物理目录路径或时钟，确保预览与实际编译摘要逐字节一致 */
export interface PluginCompileInput {
  readonly runMode: 'production' | 'debug';
  readonly nodeId: string;
  readonly runner: { readonly id: string; readonly version: number };
  readonly config: Readonly<Record<string, unknown>>;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly bindings: readonly Binding[];
  readonly bindingDigest: string;
  readonly outputsSpec: Readonly<Record<string, PortSpec>>;
  readonly outcomes: readonly string[];
  readonly writeScope?: string;
  readonly repositories?: Readonly<Record<string, RepoBaseline>>;
  /** Runtime 已按 digest 预校验并冻结的不可变资产（按 id@version@digest 索引） */
  readonly resolvedAssets: Readonly<Record<string, ResolvedAsset>>;
  /** Runtime 预校验并冻结的逻辑工作区与权限策略（纯声明式数据，不含物理临时目录） */
  readonly logicalWorkspaceSpec?: Readonly<Record<string, unknown>>;
  readonly permissionPolicy?: Readonly<Record<string, unknown>>;
  /** Runtime 在编译前预探测并冻结的宿主/工具元信息（如预探测的 codex 版本或工具链清单摘要） */
  readonly frozenToolchainFacts?: Readonly<Record<string, string>>;
}

export const MAX_MANAGED_STDIN_BYTES = 64 * 1024;

export interface ManagedProcessSpec {
  readonly executable: string;
  readonly args: readonly string[];
  /** UTF-8 text passed only to the child process's standard input. */
  readonly stdin?: string;
  /** 必须是本次 Attempt 工作目录或其内部相对子目录（经 realpath 核验防越界） */
  readonly cwdRelative?: string;
  /** 仅允许在 Runtime 白名单基础之上附加非敏感变量；严禁覆盖隔离 HOME/TMPDIR/凭据边界 */
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly stdoutRelativePath?: string;
  readonly stderrRelativePath?: string;
  /** Trusted verifier must launch candidate commands through ADF_CANDIDATE_RUNNER. */
  readonly candidateBuildRelative?: string;
}

export interface ManagedProcessResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdoutPreview: string;
  /** A bounded transient observation ended before the process closed stdout. */
  readonly stdoutTruncated?: true;
  readonly stderrPreview: string;
}

export interface PublishedBlob {
  readonly digest: string;
  readonly byteLength: number;
}

export interface ExecutionCapabilities {
  readonly runId: string;
  readonly attemptId: string;
  readonly runMode: 'production' | 'debug';
  readonly workspaceDir: string;
  /** Trusted host-only output/control directory, if distinct from the process workspace.
   * Never pass this path to an external Agent. */
  readonly managedWorkspaceDir?: string;
  readonly abortSignal: AbortSignal;
  readBlobBytes(digest: string, maxBytes?: number): Promise<Uint8Array>;
  readBlobUtf8(digest: string, maxBytes?: number): Promise<string>;
  materializeBlobToWorkspace(
    digest: string,
    destRelativePath: string,
    options?: { readonly readOnly?: boolean },
  ): Promise<string>;
  putBlobBytes(bytes: Uint8Array): Promise<PublishedBlob>;
  putBlobFromWorkspace(relativePath: string): Promise<PublishedBlob>;
  materializeGitRef?(ref: ArtifactRef, destRelativePath: string): Promise<string>;
  publishGitSnapshot?(repoId: string, relativePath: string, port: string): Promise<ArtifactRef>;
  /** 在本次 Attempt 专属的单一受管进程组监督器内运行命令；超时或取消统一触发整组停写证明 */
  runManagedProcess(spec: ManagedProcessSpec): Promise<ManagedProcessResult>;
  /** 稳定分配合法 ArtifactPointer（按 runId+attemptId+role/port 确定性构造 id，version 固定从 1 起） */
  allocateArtifactPointer(roleOrPort: string, digest: string): ArtifactPointer;
  /** 查询当前或 Fork 继承的候选生产者归因，专供 evaluator 组装 EvaluationReport */
  lookupAttemptAttribution(attemptId: string): AttemptAttribution | undefined;
  /** 读取经 Runtime 独立核验过的冻结评测清单（含验证器/工具链/用例摘要） */
  resolveVerifiedEvalManifest(evalSpecDigest: string): Promise<VerifiedEvalManifest>;
}

export type PluginExecuteResult =
  | {
      readonly status: 'succeeded';
      readonly outcome: string;
      readonly outputs: Readonly<Record<string, ArtifactRef>>;
      /** For commands with a nonzero outcome, retain the distinction between exit statuses. */
      readonly exitCode?: number;
      /** Digest of an optional, host-local visible session. Never an execution or evaluation input. */
      readonly sessionDigest?: string;
      readonly lateBoundObservations?: readonly string[];
    }
  | {
      readonly status: 'failed';
      readonly error: string;
      readonly diagnosticsRef?: ArtifactPointer;
    };

export interface DryRunExplanation {
  readonly summary: string;
  readonly steps: readonly string[];
  readonly lateBoundNotes: readonly string[];
}

export interface RunnerPlugin {
  /** Host uses this marker to verify the manifest and freeze evaluator-specific tools. */
  readonly evaluation?: Pick<Evaluator, 'probe'>;
  readonly id: string;
  readonly version: number;
  validateConfig(
    config: Readonly<Record<string, unknown>>,
    context: PluginConfigValidationContext,
  ): readonly PluginDiagnostic[];
  /** 同步纯函数：零 IO、零时钟、零随机数、零环境变量、零子进程、零模型调用 */
  compile(input: PluginCompileInput): CompiledEnvelope;
  /** 只消费已持久化的 start.envelope；禁止自行上报 stopped */
  execute(
    envelope: CompiledEnvelope,
    capabilities: ExecutionCapabilities,
  ): Promise<PluginExecuteResult>;
  /** Recover outputs from an already stopped managed process; must never execute commands. */
  collectResult?(
    envelope: CompiledEnvelope,
    processResult: ManagedProcessResult,
    capabilities: ExecutionCapabilities,
  ): Promise<PluginExecuteResult>;
  /** 可选：只读解释已编译信封，绝不成为第二条编译路径 */
  dryRun?(envelope: CompiledEnvelope): DryRunExplanation;
}

export interface VerifiedEvalManifest {
  readonly verifierDigest: string;
  readonly toolchain: Readonly<Record<string, string>>;
  readonly compilerArgs: readonly string[];
  readonly testSetDigest: string;
  readonly referenceOutputDigest: string;
  readonly metric: string;
  readonly direction: 'minimize' | 'maximize';
  readonly aggregation: string;
  readonly verifiedBaselines?: readonly {
    readonly candidateDigest: string;
    readonly generatorEnvelopeDigest: string;
    readonly source: string;
  }[];
}

export interface EnvelopeDiffEntry {
  readonly field: keyof CompiledEnvelope;
  readonly left?: unknown;
  readonly right?: unknown;
}

export interface EnvelopeDiff {
  readonly entries: readonly EnvelopeDiffEntry[];
}

export type PreviewResult =
  | {
      readonly status: 'compiled';
      readonly envelope: CompiledEnvelope;
      readonly envelopeDigest: string;
      readonly diff?: EnvelopeDiff;
      readonly dryRun?: DryRunExplanation;
    }
  | { readonly status: 'no_recorded_envelope'; readonly attemptStatus: Attempt['status'] }
  | { readonly status: 'pending_bindings'; readonly pendingBindings: readonly string[] }
  | { readonly status: 'not_exec' | 'not_awaiting_submit'; readonly message: string };

/** Only observations cross this boundary. The host supplies attribution and report identity. */
export interface EvaluationMeasurement
  extends Pick<
    EvaluationReportPayload,
    'hardGatePassed' | 'metrics' | 'failureCategory' | 'summary'
  > {
  readonly diagnosticsRelativePath?: string;
}

export interface EvaluationInput {
  readonly envelope: CompiledEnvelope;
  readonly manifest: VerifiedEvalManifest;
  readonly candidate: ArtifactRef;
}

export type MeasurementReader = Pick<
  ExecutionCapabilities,
  'putBlobFromWorkspace' | 'readBlobUtf8'
>;

/** Trusted, versioned adapter. Recovery may inspect completed output but cannot launch work. */
export interface Evaluator {
  probe?(manifest: VerifiedEvalManifest): Readonly<Record<string, string>>;
  readonly id: string;
  readonly version: number;
  measure(
    input: EvaluationInput,
    capabilities: ExecutionCapabilities,
  ): Promise<EvaluationMeasurement>;
  collect(
    input: EvaluationInput,
    result: ManagedProcessResult,
    reader: MeasurementReader,
  ): Promise<EvaluationMeasurement>;
}
