export interface WorkflowBundle {
  readonly irVersion: 'wf.ir/v1';
  readonly bundleDigest: string;
  readonly entry: string; // 根图 graphDigest
  readonly graphs: Readonly<Record<string, GraphDef>>; // key 必须严格等于 computeGraphDigest(graph)
  readonly sourceMap?: Readonly<Record<string, unknown>>;
}

export type ArtifactKind = 'text' | 'json' | 'file' | 'git-ref' | 'eval-report';

export interface PortSpec {
  readonly kind: ArtifactKind;
  readonly schemaRef?: string;
}

export interface GraphInputPortSpec extends PortSpec {
  readonly required?: boolean; // 默认 true
}

export interface InputSpec extends PortSpec {
  readonly required: boolean;
  readonly fromPort?: string; // 省略时按消费者端口名匹配
  readonly lineageMatch?: readonly string[]; // 要求该产物 parents 包含本节点当前绑定指定端口的同一版本指针
}

export interface ExecStepNode {
  readonly kind: 'exec';
  /** 含外部 Agent CLI、确定性验证器/Evaluator、以及 Layer 2 进程内零子进程 builtin:router */
  readonly runner: { readonly id: string; readonly version: number };
  readonly config: Readonly<Record<string, unknown>>;
  readonly inputs: Readonly<Record<string, InputSpec>>;
  readonly outputs: Readonly<Record<string, PortSpec>>;
  readonly outcomes: readonly string[]; // 必填、非空、去重
  readonly writeScope?: string; // 单机单 Run 内写互斥作用域
  readonly activationMode?: 'auto' | 'explicit'; // 默认 'auto'；仅控制启动时机，不豁免静态必填检查
}

export interface GateNode {
  readonly kind: 'gate';
  readonly inputs: Readonly<Record<string, InputSpec>>;
  readonly checklistRef?: AssetRef;
  readonly outcomes: readonly ('pass' | 'reject')[]; // 必填、非空、去重
  /** 审批 pass 时向后续节点重发布哪些冻结输入端口（默认发布全部 inputs 逻辑端口，锁定已审版本） */
  readonly publishApprovedInputs?: readonly string[];
  /** 可选：审批 reject 时若人工提供了类型化反馈产物（feedbackRef），发布到哪个逻辑端口（如 'rejection_feedback'） */
  readonly rejectFeedbackOutput?: { readonly port: string; readonly spec: PortSpec };
  readonly activationMode?: 'auto' | 'explicit'; // 默认 'auto'
}

export interface CallNode {
  readonly kind: 'call';
  readonly graphDigest: string;
  readonly inputMap: Readonly<Record<string, string>>; // 子图输入端口 -> 父图逻辑端口
  readonly outputMaps: Readonly<Record<string, Readonly<Record<string, string>>>>; // 子图 outcome -> (父图逻辑端口 -> 子图出口端口)
  readonly activationMode?: 'auto' | 'explicit';
}

export interface LoopCarrySpec {
  /** 首轮从父帧读取的种子逻辑端口（省略则首轮不传，body 对应输入须为 required: false） */
  readonly initialFromParentPort?: string;
  /** 正常续轮时从本轮 body 出口读取并传递给下一轮的端口名（字符串统一名，或按 continueOutcome 映射） */
  readonly fromBodyOutputPort?: string | Readonly<Record<string, string>>;
  /** 是否承接 abort_iteration(feedbackRef) 注入的外部反馈（同一 Loop 至多 1 个键可设为 true） */
  readonly acceptAbortFeedback?: boolean;
}

export interface LastOrEarlyExitSelection {
  readonly kind: 'last_or_early_exit';
  /**
   * 退出映射：
   * - 每个 stopOutcome 均须在此声明（父图逻辑端口 -> 停止轮 body 出口端口）；
   * - 'budget_exhausted' 必含（正常耗尽时映射末轮 body 出口端口，静态校验对全部 continueOutcomes 均有效）；
   * - 末轮被 abort_iteration 耗尽时走独立零输出保留出口 'aborted_exhausted'（无需在 outputMaps 声明）。
   */
  readonly outputMaps: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface BestEvaluatedSelection {
  readonly kind: 'best_evaluated';
  /** body 出口中代表参选候选产物的端口名（由生成器产出、body 出口转发） */
  readonly candidateBodyPort: string;
  /** body 出口中代表 EvaluationReport 的端口名（由评测器产出，kind 须为 'eval-report'） */
  readonly reportBodyPort: string;
  /** 本搜索实例固定的评测口径摘要（强校验每份参选报告的 evalSpecDigest 与之相等） */
  readonly evalSpecDigest: string;
  readonly objectiveMetric: string;
  readonly direction: 'maximize' | 'minimize';
  /** 可选：达标早停阈值（maximize 用 >=，minimize 用 <=，仅对 hardGatePassed === true 生效） */
  readonly targetThreshold?: number;
  /** 可选：同口径验证过的第 0 号基线候选与报告（必须成对声明） */
  readonly baselineCandidateParentPort?: string;
  readonly baselineReportParentPort?: string;
  /** 退出时发布到父图的两个互异逻辑端口名（'target_met' 与 'completed_with_incumbent' 均保证发布） */
  readonly bestCandidateParentPort: string;
  readonly bestReportParentPort: string;
  /** 可选：自动注入当前 Incumbent 候选与报告到下一轮 body 的输入端口名（body 端须声明为 required: false） */
  readonly injectIncumbentCandidatePort?: string;
  readonly injectIncumbentReportPort?: string;
}

export type LoopSelectionSpec = LastOrEarlyExitSelection | BestEvaluatedSelection;

export interface LoopNode {
  readonly kind: 'loop';
  readonly bodyGraphDigest: string;
  /** 跨所有轮次不变的冻结父图输入映射：body 输入端口 -> 父图逻辑端口（目标键与 carry / injectIncumbent* 两两不相交） */
  readonly inputMap: Readonly<Record<string, string>>;
  /** 显式类型化轮间状态传递：key 为 body 输入端口名 */
  readonly carry: Readonly<Record<string, LoopCarrySpec>>;
  readonly budget: {
    readonly maxIterations: number; // 严格正整数 >= 1（含首轮与被中断轮，不含 Attempt 技术重试）
  };
  /** 互斥且并集恰好覆盖 bodyGraph.outcomes；不得与保留出口 'budget_exhausted' / 'aborted_exhausted' 重名 */
  readonly continueOutcomes: readonly string[];
  readonly stopOutcomes: readonly string[];
  readonly selection: LoopSelectionSpec;
  readonly activationMode?: 'auto' | 'explicit';
}

export type NodeDef = ExecStepNode | GateNode | CallNode | LoopNode;

export type EdgeTarget =
  | { readonly kind: 'node'; readonly nodeId: string }
  | { readonly kind: 'graph_outcome'; readonly outcome: string };

export interface EdgeDef {
  readonly id: string;
  readonly from: string;
  /**
   * 合法出口集合：
   * - exec: node.outcomes
   * - gate: node.outcomes
   * - call: Object.keys(subGraph.outcomes)
   * - loop (last_or_early_exit): [...stopOutcomes, 'budget_exhausted', 'aborted_exhausted']
   * - loop (best_evaluated): ['target_met', 'completed_with_incumbent', 'no_valid_candidate']
   */
  readonly outcome: string;
  readonly to: EdgeTarget;
}

export interface GraphDef {
  readonly id: string;
  readonly version: number;
  readonly inputs: Readonly<Record<string, GraphInputPortSpec>>;
  readonly outcomes: Readonly<
    Record<string, { readonly outputs: Readonly<Record<string, PortSpec>> }>
  >;
  readonly entryNodeId: string;
  readonly nodes: Readonly<Record<string, NodeDef>>;
  readonly edges: readonly EdgeDef[]; // 严格无环 DAG，无返工回边
}

export interface AssetRef {
  readonly id: string;
  readonly version: number;
  readonly digest: string;
  readonly kind?: 'prompt' | 'skill' | 'memory' | 'checklist' | 'policy';
}

export interface ArtifactPointer {
  readonly id: string;
  readonly version: number;
  readonly digest: string;
}

export interface GitRefMeta {
  readonly repoId: string;
  readonly baseCommit: string;
  readonly headCommit: string;
}

export interface EvaluationReportPayload {
  /** 强绑定被评测的候选产物本人（按 id/version/digest 逐字段相等校验） */
  readonly candidatePointer: ArtifactPointer;
  /** 归因：产生该候选的 CompiledEnvelope 摘要（若候选由本 Run 已知 Attempt 产出，运行时核对其一致） */
  readonly generatorEnvelopeDigest: string;
  /** 评测器身份与执行信封摘要（若报告由本 Run 已知 Attempt 产出，运行时核对其一致） */
  readonly evaluator: {
    readonly id: string;
    readonly version: number;
    readonly envelopeDigest: string;
  };
  /** 可比性标尺：硬验证器 + 测试集 + 基线 + 工具链 + 指标方向与采样聚合规则的固定摘要 */
  readonly evalSpecDigest: string;
  /** 硬正确性门禁是否通过（如源码编译通过 + 数值等价测试通过） */
  readonly hardGatePassed: boolean;
  /** 结构化标量指标（仅限有限实数） */
  readonly metrics: Readonly<Record<string, number>>;
  readonly failureCategory?: 'candidate_compile_error' | 'correctness_failed' | 'timeout' | 'other';
  readonly summary?: string;
  readonly diagnosticsRef?: ArtifactPointer;
}

export interface ArtifactRef extends ArtifactPointer {
  readonly kind: ArtifactKind;
  readonly producerAttemptId: string | null; // null 仅用于入口基线或外部人工反馈；Fork 历史原件严格保留原值
  readonly parents: readonly ArtifactPointer[]; // 扁平血缘指针
  readonly schemaRef?: string;
  readonly gitRef?: GitRefMeta; // kind === 'git-ref' 时必填
  readonly evalReport?: EvaluationReportPayload; // kind === 'eval-report' 时必填
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface Binding {
  readonly consumerPort: string;
  readonly ref: ArtifactRef;
}

export interface CompiledEnvelope {
  readonly plugin: { readonly id: string; readonly version: number };
  readonly envelopeDigest: string;
  readonly instructions?: string;
  readonly promptRef?: AssetRef;
  readonly skills?: readonly (AssetRef & { readonly mode: 'required' | 'optional' })[];
  readonly memories?: readonly AssetRef[]; // 显式注入的领域经验/启发式条目（按序固定）
  readonly inputs: readonly Binding[];
  readonly workspaceSpec?: Readonly<Record<string, unknown>>;
  readonly toolPermissions?: Readonly<Record<string, unknown>>;
  readonly lateBoundNotes?: readonly string[]; // 标出仓库规则、CLI 版本、宿主工具链等晚绑定项
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RepoBaseline {
  readonly repoId: string;
  readonly baseCommit: string;
  readonly targetBranch?: string;
}

/** 从根图出发定位任意嵌套图的稳定调用槽位路径（不受草稿子图 graphDigest 变化影响） */
export interface GraphPathStep {
  readonly nodeId: string;
  readonly slot: 'call' | 'loop_body';
}

/** 记录某调用路径上已实际执行过的不可变前缀约束（支持 Fork-of-Fork 延续校验） */
export interface FrozenPrefixRecord {
  readonly graphPath: readonly GraphPathStep[]; // [] 表示根图
  readonly entryNodeId: string;
  /** 已执行节点 ID -> 规范化语义摘要（对 Call/Loop 排除可随下游草稿变化的子图 digest 字段） */
  readonly executedNodes: Readonly<
    Record<string, { readonly kind: NodeDef['kind']; readonly semanticDigest: string }>
  >;
  /** 已走过的有向边 */
  readonly traversedEdges: readonly {
    readonly id: string;
    readonly from: string;
    readonly outcome: string;
    readonly to: EdgeTarget;
  }[];
}

export interface ForkOrigin {
  readonly sourceRunId: string;
  readonly ancestorRunIds?: readonly string[];
  readonly sourceCheckpointId: string;
  readonly sourceEventSeq: number;
  readonly sourceBundleDigest: string;
  readonly proposalId?: string;
}

export type OrchestrationBackend = 'langgraph-v1';

export interface RunBaselineSnapshot {
  /** Absent on every legacy run; persisted at owner-selected initialization. */
  readonly orchestration?: OrchestrationBackend;
  readonly runId: string;
  readonly bundleDigest: string;
  readonly runMode: 'production' | 'debug';
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly repositories?: Readonly<Record<string, RepoBaseline>>;
  readonly entryArtifacts: Readonly<Record<string, ArtifactRef>>;
  readonly forkOrigin?: ForkOrigin;
}

export interface CallFrame {
  readonly frameInstanceId: string;
  readonly parentFrameId: string | null;
  readonly parentActivationId: string | null;
  readonly callSiteId: string | null;
  /** 从根图到达该帧的稳定静态槽位路径（用于 initFork 跨摘要配对图） */
  readonly graphPath: readonly GraphPathStep[];
  readonly loopActivationId?: string;
  readonly iteration?: number;
  readonly graphDigest: string;
  readonly status: 'active' | 'exited' | 'aborted';
  readonly exitedOutcome?: string;
  readonly inputBindings: Readonly<Record<string, ArtifactRef>>;
  readonly completedNodeOrder: readonly string[]; // 有序已完成激活 ID（DAG 永不截断）
  readonly currentActivationId: string | null;
}

export interface GateDecisionRecord {
  readonly decisionId: string;
  readonly gateInstanceId: string;
  readonly bindingDigest: string;
  readonly actorId: string;
  readonly outcome: 'pass' | 'reject';
  readonly reason?: string;
  readonly feedbackRef?: ArtifactRef;
  readonly decidedAt: string;
  /** 覆盖 gateInstanceId, bindingDigest, actorId, outcome, reason, feedbackRef（排除 signal.id 与 decidedAt） */
  readonly payloadDigest: string;
}

export interface GateState {
  readonly gateInstanceId: string;
  readonly bindings: readonly Binding[];
  readonly bindingDigest: string;
  readonly status: 'open' | 'decided' | 'cancelled';
  readonly decision?: GateDecisionRecord;
}

export interface LoopCandidateRecord {
  readonly iteration: number; // 0 表示基线候选，>= 1 表示搜索轮次
  readonly iterationFrameId: string | null;
  readonly candidateRef: ArtifactRef;
  readonly reportRef: ArtifactRef;
  readonly hardGatePassed: boolean;
  readonly eligibleForIncumbent: boolean; // hardGatePassed === true 且目标指标为有限数
  readonly objectiveScore?: number;
  readonly recordedSourceRunId: string; // 明确 recordedEventSeq 所属历史流
  readonly recordedEventSeq: number;
}

export interface LoopIterationRecord {
  readonly iteration: number;
  readonly frameInstanceId: string;
  readonly status: 'running' | 'completed' | 'aborted';
  readonly entryCarry: Readonly<Record<string, ArtifactRef>>; // 该轮入轮时的 carry 快照（用于打断续轮恢复）
  readonly bodyOutcome?: string;
  readonly endReason?:
    | 'continue'
    | 'early_stop'
    | 'target_met'
    | 'budget_exhausted'
    | 'aborted_by_control';
  readonly abortFeedbackRef?: ArtifactRef;
}

export interface LoopActivation {
  readonly loopActivationId: string;
  readonly parentActivationId: string;
  readonly frameInstanceId: string;
  readonly nodeId: string;
  readonly status: 'active' | 'completed' | 'cancelled';
  readonly maxIterations: number;
  readonly startedIterations: number;
  readonly frozenParentInputs: Readonly<Record<string, ArtifactRef>>;
  readonly currentCarry: Readonly<Record<string, ArtifactRef>>;
  readonly iterations: readonly LoopIterationRecord[];
  readonly candidates: readonly LoopCandidateRecord[];
  readonly incumbentIndex: number | null;
  readonly stopReason?: 'early_stop' | 'target_met' | 'budget_exhausted' | 'cancelled';
  readonly outcome?: string;
}

export interface NodeActivation {
  readonly activationId: string;
  readonly frameInstanceId: string;
  readonly nodeId: string;
  readonly nodeKind: NodeDef['kind'];
  readonly status: 'awaiting_submit' | 'active' | 'completed' | 'cancelled';
  readonly outcome?: string;
  readonly routedEdgeId?: string;
  readonly routedTarget?: EdgeTarget;
  readonly currentAttemptId?: string; // kind === 'exec'（仅指向本 Run 内 Attempt）
  readonly gate?: GateState; // kind === 'gate'
  readonly childFrameInstanceId?: string; // kind === 'call'
  readonly loopActivationId?: string; // kind === 'loop'
  readonly producedArtifacts: Readonly<Record<string, ArtifactRef>>;
}

export interface AttemptBase {
  readonly id: string;
  readonly createdSeq: number; // 等于对应 AttemptCreated.eventSeq
  readonly runId: string;
  readonly frameInstanceId: string;
  readonly activationId: string;
  readonly nodeId: string;
  readonly runner: { readonly id: string; readonly version: number };
  readonly writeScope?: string;
  readonly bindings: readonly Binding[];
  readonly bindingDigest: string;
}

export type Attempt =
  | (AttemptBase & { readonly status: 'pending_compile' })
  | (AttemptBase & { readonly status: 'compile_failed'; readonly compileError: string })
  | (AttemptBase & {
      readonly status: 'cancelled';
      readonly cancelReason: string;
      readonly compiledContext?: CompiledEnvelope;
    })
  | (AttemptBase & {
      readonly status: 'waiting_write_lock';
      readonly compiledContext: CompiledEnvelope;
    })
  | (AttemptBase & { readonly status: 'running'; readonly compiledContext: CompiledEnvelope })
  | (AttemptBase & {
      readonly status: 'stopping';
      readonly compiledContext: CompiledEnvelope;
      readonly stopReason: string;
    })
  | (AttemptBase & {
      readonly status: 'stopped';
      readonly compiledContext: CompiledEnvelope;
      readonly stopReason: string;
    })
  | (AttemptBase & {
      readonly status: 'succeeded';
      readonly compiledContext: CompiledEnvelope;
      readonly outcome: string;
      readonly outputs: Readonly<Record<string, ArtifactRef>>;
    })
  | (AttemptBase & {
      readonly status: 'failed';
      readonly compiledContext: CompiledEnvelope;
      readonly error: string;
    });

export interface CheckpointFrameLocator {
  readonly frameInstanceId: string;
  readonly graphPath: readonly GraphPathStep[];
  readonly graphDigest: string;
  readonly callSiteId: string | null;
  readonly loopActivationId?: string;
  readonly iteration?: number;
}

/** 不可变静止阶段检查点；sourceEventSeq 严格等于对应 CheckpointRecorded 事件自身序号 */
export interface RunCheckpoint {
  readonly checkpointId: string;
  readonly checkpointVersion: 'wf.ckpt/v2';
  readonly kind: 'stage_completed';
  readonly sourceRunId: string;
  readonly sourceEventSeq: number;
  readonly sourceBundleDigest: string;
  readonly frameChain: readonly CheckpointFrameLocator[];
  readonly targetFrameId: string; // 该切点当前所在帧
  readonly completedNodeId: string;
  readonly completedActivationId: string;
  readonly completedOutcome: string;
  readonly routedEdgeId: string;
  readonly nextTarget: EdgeTarget;
  /** 仅当位于根帧且 nextTarget.kind === 'graph_outcome'（即整个根 Run 结束）时为 false；子帧/Loop 内 graph_outcome 仍为 true */
  readonly resumable: boolean;
  readonly effectiveArtifactsSummary: Readonly<Record<string, ArtifactPointer>>;
}

/** Historical evidence only, without an Attempt's lifecycle or scheduling state. */
export interface AttemptAttribution {
  readonly runner: AttemptBase['runner'];
  /** Missing for a known terminal attempt that never obtained a compiled envelope. */
  readonly envelopeDigest?: string;
}

export interface RunFactsProjection {
  readonly runId: string;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly completedOutcome?: string;
  readonly terminationCode?: string;
  readonly terminationMessage?: string;
  readonly bundle: WorkflowBundle;
  readonly baseline: RunBaselineSnapshot;
  readonly eventSeq: number;
  readonly idSeq: number;
  readonly rootFrameId: string;
  readonly frames: Readonly<Record<string, CallFrame>>;
  readonly activations: Readonly<Record<string, NodeActivation>>;
  readonly loopActivations: Readonly<Record<string, LoopActivation>>;
  readonly attempts: Readonly<Record<string, Attempt>>;
  readonly writeLocks: Readonly<Record<string, string>>;
  readonly checkpoints: Readonly<Record<string, RunCheckpoint>>;
  readonly recordedDecisions: Readonly<Record<string, GateDecisionRecord>>;
  /** Fork 导入时保留的历史冻结前缀约束，供后续 Fork-of-Fork 继续校验 */
  readonly inheritedFrozenPrefixes: readonly FrozenPrefixRecord[];
  readonly inheritedAttemptAttributions?: Readonly<Record<string, AttemptAttribution>>;
}

export interface BundleValidationDiagnostic {
  readonly code: string;
  readonly graphDigest?: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
  readonly port?: string;
  readonly message: string;
}

export interface BundleValidationResult {
  readonly valid: boolean;
  readonly diagnostics: readonly BundleValidationDiagnostic[];
}

export interface InitRunInput {
  readonly runId: string;
  readonly bundle: WorkflowBundle;
  readonly runMode: 'production' | 'debug';
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly repositories?: Readonly<Record<string, RepoBaseline>>;
  readonly entryArtifacts: Readonly<Record<string, ArtifactRef>>;
}

export interface InitForkInput {
  readonly newRunId: string;
  readonly sourceEvents: readonly KernelEvent[]; // 源 Run 已提交事件流（可为完整流，内核自动截断至 checkpoint.sourceEventSeq）
  readonly checkpointId: string;
  readonly draftBundle: WorkflowBundle;
  readonly proposalId?: string;
  /** Defaults to debug only when undefined; never inherits production from the source. */
  readonly runMode?: 'debug' | 'production';
}

export interface ForkDiagnostic {
  readonly code: string;
  readonly graphPath?: readonly GraphPathStep[];
  readonly nodeId?: string;
  readonly port?: string;
  readonly message: string;
}

export type ForkResult =
  | {
      readonly outcome: { readonly accepted: true };
      readonly events: readonly KernelEvent[];
      readonly intents: readonly ActionIntent[];
      readonly waitingReasons: readonly WaitingReason[];
    }
  | {
      readonly outcome: {
        readonly accepted: false;
        readonly code: string;
        readonly message: string;
      };
      readonly diagnostics: readonly ForkDiagnostic[];
      readonly events: readonly [];
      readonly intents: readonly [];
      readonly waitingReasons: readonly [];
    };

export type AttemptReportedSignal =
  | {
      readonly id: string;
      readonly kind: 'AttemptReported';
      readonly attemptId: string;
      readonly state: 'compiled';
      readonly compiledContext: CompiledEnvelope;
    }
  | {
      readonly id: string;
      readonly kind: 'AttemptReported';
      readonly attemptId: string;
      readonly state: 'compile_failed';
      readonly error: string;
    }
  | {
      readonly id: string;
      readonly kind: 'AttemptReported';
      readonly attemptId: string;
      readonly state: 'succeeded';
      readonly outcome: string;
      readonly outputs: Readonly<Record<string, ArtifactRef>>;
    }
  | {
      readonly id: string;
      readonly kind: 'AttemptReported';
      readonly attemptId: string;
      readonly state: 'failed';
      readonly error: string;
    }
  | {
      readonly id: string;
      readonly kind: 'AttemptReported';
      readonly attemptId: string;
      readonly state: 'stopped';
    };

export type FlowRequestedSignal =
  | {
      readonly id: string;
      readonly kind: 'FlowRequested';
      readonly actorId: string;
      readonly action: 'submit';
      readonly targetActivationId: string;
      readonly reason?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'FlowRequested';
      readonly actorId: string;
      readonly action: 'retry_step';
      readonly targetActivationId: string;
      readonly failedAttemptId: string;
      readonly reason?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'FlowRequested';
      readonly actorId: string;
      readonly action: 'abort_iteration';
      readonly expectedIterationFrameId: string;
      readonly feedbackRef?: ArtifactRef;
      readonly reason?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'FlowRequested';
      readonly actorId: string;
      readonly action: 'cancel';
      readonly reason?: string;
    };

export type Signal =
  | {
      readonly id: string;
      readonly kind: 'DecisionRecorded';
      readonly decisionId: string;
      readonly gateInstanceId: string;
      readonly bindingDigest: string;
      readonly actorId: string;
      readonly outcome: 'pass' | 'reject';
      readonly reason?: string;
      readonly feedbackRef?: ArtifactRef; // 仅 reject 且 GateNode 声明了 rejectFeedbackOutput 时允许提供
    }
  | AttemptReportedSignal
  | FlowRequestedSignal;

export interface AdvanceMeta {
  readonly now: string;
  /** Host-only plans from the selected scheduler, not client/RPC inputs. */
  readonly orchestrationEntry?: {
    readonly backend: OrchestrationBackend;
    readonly nodeId: string;
    readonly parallelBridge?: true;
    readonly staticCall?: true;
    readonly staticLoop?: true;
    readonly attributedLoop?: true;
  };
  readonly orchestrationEdgeId?: string;
  readonly orchestrationFork?: {
    readonly scoredLoop?: true;
    readonly sourceRunId: string;
    readonly sourceCheckpointId: string;
    readonly sourceEventSeq: number;
    readonly sourceBundleDigest: string;
    readonly draftBundleDigest: string;
    readonly routedEdgeId: string;
    readonly nextTarget: EdgeTarget;
  };
  readonly orchestrationEntries?: Readonly<Record<string, string>>;
  readonly orchestrationRoutes?: readonly OrchestrationRouteWitness[];
  readonly orchestrationLoop?: {
    readonly frameInstanceId: string;
    readonly loopActivationId: string;
    readonly iteration: number;
    readonly nextIncumbentIndex: number | null;
    readonly candidateDigest: string;
    readonly reportDigest: string;
    readonly action: 'continue' | 'target_met' | 'early_stop' | 'budget_exhausted';
  };
}
export interface OrchestrationRouteWitness {
  readonly frameInstanceId: string;
  readonly activationId: string;
  readonly edgeId: string;
}

export type ActionIntent =
  | {
      readonly id: string;
      readonly kind: 'compile';
      readonly attemptId: string;
      readonly runner: { readonly id: string; readonly version: number };
      readonly config: Readonly<Record<string, unknown>>;
      readonly bindings: readonly Binding[];
      readonly bindingDigest: string;
    }
  | {
      readonly id: string;
      readonly kind: 'start';
      readonly attemptId: string;
      readonly envelope: CompiledEnvelope;
    }
  | {
      readonly id: string;
      readonly kind: 'stop';
      readonly attemptId: string;
      readonly reason: string;
    }
  | {
      readonly id: string;
      readonly kind: 'notify_gate';
      readonly gateInstanceId: string;
      readonly nodeId: string;
      readonly bindingDigest: string;
    };

export interface WaitingReason {
  readonly code:
    | 'awaiting_compile'
    | 'awaiting_write_lock'
    | 'attempt_running'
    | 'attempt_stopping'
    | 'awaiting_decision'
    | 'awaiting_submit'
    | 'missing_required_input'
    | 'lineage_mismatch'
    | 'compile_failed'
    | 'attempt_failed';
  readonly frameInstanceId: string;
  readonly nodeId: string;
  readonly activationId: string;
  readonly attemptId?: string;
  readonly gateInstanceId?: string;
  readonly blockingPort?: string;
  readonly blockingWriteScope?: string;
  readonly message: string;
}

export interface AdvanceResult {
  readonly outcome:
    | { readonly accepted: true }
    | { readonly accepted: false; readonly code: string; readonly message: string };
  readonly events: readonly KernelEvent[];
  readonly intents: readonly ActionIntent[];
  readonly waitingReasons: readonly WaitingReason[];
}

export interface KernelEventBase {
  readonly eventSeq: number;
  readonly occurredAt: string;
  readonly idSeqAfter: number;
}

export interface ForkRestoredSnapshot {
  readonly frames: Readonly<Record<string, CallFrame>>;
  readonly activations: Readonly<Record<string, NodeActivation>>;
  readonly loopActivations: Readonly<Record<string, LoopActivation>>;
  readonly inheritedFrozenPrefixes: readonly FrozenPrefixRecord[];
  readonly inheritedAttemptAttributions?: Readonly<Record<string, AttemptAttribution>>;
}

/** 按 nextStatus 严格判别联合的 AttemptTransitioned（杜绝缺信封的 running 或缺 outputs 的 succeeded） */
export type AttemptTransitionedPayload =
  | { readonly nextStatus: 'compile_failed'; readonly error: string }
  | { readonly nextStatus: 'cancelled'; readonly cancelReason: string }
  | { readonly nextStatus: 'waiting_write_lock'; readonly compiledContext: CompiledEnvelope }
  | { readonly nextStatus: 'running'; readonly compiledContext?: CompiledEnvelope } // pending_compile->running 带 compiledContext；waiting_write_lock->running 沿用已有 compiledContext
  | { readonly nextStatus: 'stopping'; readonly stopReason: string }
  | { readonly nextStatus: 'stopped' }
  | {
      readonly nextStatus: 'succeeded';
      readonly outcome: string;
      readonly outputs: Readonly<Record<string, ArtifactRef>>;
    }
  | { readonly nextStatus: 'failed'; readonly error: string };

export type KernelEvent =
  | (KernelEventBase & {
      readonly kind:
        | 'RunInitialized'
        | 'RunInitializedLangGraphV1'
        | 'RunInitializedLangGraphBridgeV1'
        | 'RunInitializedLangGraphCallV1'
        | 'RunInitializedLangGraphLoopV1'
        | 'RunInitializedLangGraphForkV1'
        | 'RunInitializedLangGraphAttributedLoopV1'
        | 'RunInitializedLangGraphScoredForkV1';
      readonly runId: string;
      readonly bundle: WorkflowBundle;
      readonly baseline: RunBaselineSnapshot;
      readonly rootFrameId: string;
      readonly forkRestored?: ForkRestoredSnapshot;
    })
  | (KernelEventBase & {
      readonly kind: 'RunTerminated';
      readonly status: 'completed' | 'failed' | 'cancelled';
      readonly completedOutcome?: string;
      readonly code?: string;
      readonly message?: string;
    })
  | (KernelEventBase & { readonly kind: 'FrameEntered'; readonly frame: CallFrame })
  | (KernelEventBase & {
      readonly kind: 'FrameClosed';
      readonly frameInstanceId: string;
      readonly status: 'exited' | 'aborted';
      readonly exitedOutcome?: string;
    })
  | (KernelEventBase & { readonly kind: 'ActivationEntered'; readonly activation: NodeActivation })
  | (KernelEventBase & {
      /** 省略字段表示保持原值；仅当进入 completed/cancelled 时由 reducer 自动清除所属帧 currentActivationId（completed 追加一次 completedNodeOrder） */
      readonly kind: 'ActivationUpdated';
      readonly activationId: string;
      readonly status: NodeActivation['status'];
      readonly outcome?: string;
      readonly routedEdgeId?: string;
      readonly routedTarget?: EdgeTarget;
      readonly currentAttemptId?: string;
      readonly childFrameInstanceId?: string;
      readonly loopActivationId?: string;
      readonly producedArtifacts?: Readonly<Record<string, ArtifactRef>>;
    })
  | (KernelEventBase & {
      readonly kind: 'GateOpened';
      readonly activationId: string;
      readonly gate: GateState;
    })
  | (KernelEventBase & {
      readonly kind: 'GateClosed';
      readonly gateInstanceId: string;
      readonly status: 'cancelled';
    })
  | (KernelEventBase & { readonly kind: 'DecisionAccepted'; readonly decision: GateDecisionRecord })
  | (KernelEventBase & { readonly kind: 'LoopOpened'; readonly loop: LoopActivation })
  | (KernelEventBase & {
      /** 唯一权威更新 startedIterations 与 loop.currentCarry 的事件 */
      readonly kind: 'LoopIterationStarted';
      readonly loopActivationId: string;
      readonly iteration: LoopIterationRecord;
      readonly nextCarry: Readonly<Record<string, ArtifactRef>>;
    })
  | (KernelEventBase & {
      readonly kind: 'LoopIterationClosed';
      readonly loopActivationId: string;
      readonly iteration: number;
      readonly status: 'completed' | 'aborted';
      readonly bodyOutcome?: string;
      readonly endReason: NonNullable<LoopIterationRecord['endReason']>;
      readonly abortFeedbackRef?: ArtifactRef;
    })
  | (KernelEventBase & {
      readonly kind: 'LoopCandidateRecorded';
      readonly loopActivationId: string;
      readonly candidate: LoopCandidateRecord;
      readonly nextIncumbentIndex: number | null;
    })
  | (KernelEventBase & {
      readonly kind: 'LoopClosed';
      readonly loopActivationId: string;
      readonly status: 'completed' | 'cancelled';
      readonly stopReason: NonNullable<LoopActivation['stopReason']>;
      readonly outcome?: string;
    })
  | (KernelEventBase & {
      readonly kind: 'AttemptCreated';
      readonly attempt: Extract<Attempt, { status: 'pending_compile' }>;
    })
  | (KernelEventBase & {
      readonly kind: 'AttemptTransitioned';
      readonly attemptId: string;
    } & AttemptTransitionedPayload)
  | (KernelEventBase & { readonly kind: 'CheckpointRecorded'; readonly checkpoint: RunCheckpoint });

export interface TrajectoryProjection {
  readonly runId: string;
  readonly status: RunFactsProjection['status'];
  readonly completedOutcome?: string;
  readonly bundleDigest: string;
  readonly forkOrigin?: ForkOrigin;
  readonly totalAttempts: number;
  readonly loops: readonly {
    readonly loopActivationId: string;
    readonly nodeId: string;
    readonly status: LoopActivation['status'];
    readonly startedIterations: number;
    readonly maxIterations: number;
    readonly stopReason?: LoopActivation['stopReason'];
    readonly incumbent: LoopCandidateRecord | null;
    readonly iterations: readonly LoopIterationRecord[];
    readonly candidates: readonly LoopCandidateRecord[];
  }[];
  readonly attempts: readonly {
    readonly attemptId: string;
    readonly frameInstanceId: string;
    readonly nodeId: string;
    readonly runner: { readonly id: string; readonly version: number };
    readonly status: Attempt['status'];
    readonly envelopeDigest?: string;
    readonly outcome?: string;
  }[];
}
