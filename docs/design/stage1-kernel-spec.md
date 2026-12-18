# Stage 1 · Pure Agent Driver Kernel（`@adf/kernel`）详细设计与契约规格

> 历史设计：以下说明记录旧 Driver 时代的方案，不作为当前运行时或接口规格。
> 当前行为见[原生工作流架构](../architecture/native-workflow.md)；旧版本复现见[固定归档](../engineering/legacy-archive.md)。

> **文档状态**：`Stage 1 Design Specification (v2.0-final · 已通过 Codex 评审团精审并合入全部修订)`  
> **目标包**：`packages/kernel`（严格零运行时第三方依赖，纯 TypeScript）  
> **关联文档**：[Agent Driver v1 产品蓝图](../prd/agent-driver-v1.md) · [Agent Driver v1 架构基准](../architecture/agent-driver-v1.md)

---

## 1. 设计目标与机械确定性约束

1. **严格零外部依赖**：`packages/kernel/package.json` 的 `dependencies` 必须为空；不碰文件/网络/SQLite/子进程/系统时钟/非确定性随机数，也不读取产物原始大字节或解释任意条件表达式。
2. **字节级确定性（Canonical JSON + SHA-256 + 确定性顺序）**：
   - 内置零依赖纯 TS 的规范化 JSON（UTF-8 编码）与 SHA-256 摘要 `computeCanonicalDigest(value)`：
     - **输入域**：JSON 合法值（`null | boolean | finite number | string | array | plain object`）；遇到 `NaN`/`Infinity`/`-Infinity`/`bigint`/`function`/`symbol`（含数组中元素）抛出确定性错误；`-0` 规范化为 `0`；对象中值为 `undefined` 的键省略（数组中禁止 `undefined`）；字符串使用标准 JSON 转义；对象键按 UTF-16 码元字典序递归排序；
     - **自身摘要字段排除规则（仅排除被摘要对象顶层字段）**：计算 `bundleDigest` 时仅排除顶层 `bundleDigest` 与 `sourceMap`；计算 `graphDigest` 时对整个 `GraphDef` 规范化；计算 `envelopeDigest` 时仅排除顶层 `envelopeDigest`；计算 `bindingDigest` 时按 `consumerPort` 字典序排序 `bindings` 并覆盖可选 `checklistRef`。
   - **确定性 ID 序列与 `idSeqAfter`**：
     - 所有内部 ID（`frameInstanceId`、`activationId`、`gateInstanceId`、`loopActivationId`、`attemptId`、`checkpointId`、`intent.id`）均由 `(runId, prefix, nextIdSeq)` 生成；
     - 拒收信号与幂等重放 **零事件、零意图、零 ID 消耗**；
     - 每条事件记录落地后的 `idSeqAfter`（覆盖该事件及其关联 `ActionIntent` 消耗的全部 ID）；
     - 所有遍历顺序强制确定化：锁扫描按 `writeScope` 字典序、等待锁候选按 `createdSeq` 升序、递归关闭后代按帧创建逆序（先子后父）、`bindings` 按 `consumerPort` 字典序、`waitingReasons` 按 `(frameInstanceId, activationId, code)` 排序。
3. **遵循 Kernel 状态准入原则**：仅当状态会改变 `advance` 当前或后续调度决策时才进入内核；阶段内 `steer`/`queue`/本地交互、执行机状态与通知全部留在 Layer 3 观测态。
4. **严格区分两种重放语义**：
   - `applyEvents(base, events)`：纯事件归约重建投影，绝不重新发射任何 `ActionIntent`；在线 `advance` 内部亦复用同一个 reducer 生成新投影；
   - `advance(facts, signal, meta)`：纯函数推进，相同 `(facts, signal, meta.now)` 产出 100% 字节级一致的 `AdvanceResult`。

---

## 2. 公开 API 入口（`@adf/kernel`）

```ts
export function computeCanonicalDigest(value: unknown): string;
export function computeBundleDigest(bundle: Omit<WorkflowBundle, 'bundleDigest'>): string;
export function computeGraphDigest(graph: GraphDef): string;
export function validateBundle(bundle: WorkflowBundle): BundleValidationResult;
/** 编译信封结构与规范 JSON 预检（稀疏数组或读取异常返回 false）；最终合法性仍以 advance 裁决为准 */
export function validCompiledEnvelope(value: unknown): value is CompiledEnvelope;

export function initRun(input: InitRunInput, meta: AdvanceMeta): AdvanceResult;
export function initFork(input: InitForkInput, meta: AdvanceMeta): ForkResult;

export function advance(
  facts: RunFactsProjection,
  signal: Signal,
  meta: AdvanceMeta,
): AdvanceResult;

export function applyEvents(
  base: RunFactsProjection | null,
  events: readonly KernelEvent[],
): RunFactsProjection;

/** 统一图出口产物解析器：用于 Call 返回、Loop 结算与根 Run 完成后的宿主结果取回（允许读取已关闭根帧） */
export function resolveGraphOutputs(
  facts: RunFactsProjection,
  frameInstanceId: string,
  outcome: string,
): { readonly ok: true; readonly outputs: Readonly<Record<string, ArtifactRef>> }
 | { readonly ok: false; readonly code: string; readonly port?: string; readonly message: string };

/** RSI 预埋纯投影：从同一 RunFactsProjection 确定性投影结构化轨迹 */
export function projectTrajectory(facts: RunFactsProjection): TrajectoryProjection;

/** 从重放事实只读投影等待原因，与 initRun / advance 返回一致，不新增内核状态 */
export function projectWaitingReasons(facts: RunFactsProjection): readonly WaitingReason[];

/** 供报告消费者复用内核的结构校验；归因与可比性另行核验 */
export function isEvaluationReportArtifact(value: unknown): value is ArtifactRef & {
  readonly kind: 'eval-report';
  readonly evalReport: EvaluationReportPayload;
};
```

### 2.1 跨 Run 实验 API（`@adf/experiment`）

跨 Run 实验契约由仅依赖 `@adf/kernel` 的纯计算包维护。原从 `@adf/kernel` 导入的 `EvolutionProposal`、`EvalGateSpec`、`EvalGateVerdict`、`evaluateEvalGate` 统一改为从 `@adf/experiment` 导入。历史事件、IR、报告、提案 JSON 和 RPC v1 结构沿用原格式。

```ts
export function isEvolutionProposal(value: unknown): value is EvolutionProposal;
export function isEvalGateSpec(value: unknown): value is EvalGateSpec;
/** 按固定 evalSpecDigest 对照基线与提案评测报告 */
export function evaluateEvalGate(
  spec: EvalGateSpec,
  baselineReport: ArtifactRef,
  proposedReport: ArtifactRef,
): EvalGateVerdict;
```

---

## 3. 核心数据契约（精确 TypeScript 类型）

### 3.1 纯无环 IR（`wf.ir/v1` · 4 个正交节点原语）

```ts
export interface WorkflowBundle {
  readonly irVersion: 'wf.ir/v1';
  readonly bundleDigest: string;
  readonly entry: string;                              // 根图 graphDigest
  readonly graphs: Readonly<Record<string, GraphDef>>; // key 必须严格等于 computeGraphDigest(graph)
  readonly sourceMap?: Readonly<Record<string, unknown>>;
}

export type ArtifactKind = 'text' | 'json' | 'file' | 'git-ref' | 'eval-report';

export interface PortSpec {
  readonly kind: ArtifactKind;
  readonly schemaRef?: string;
}

export interface GraphInputPortSpec extends PortSpec {
  readonly required?: boolean;                         // 默认 true
}

export interface InputSpec extends PortSpec {
  readonly required: boolean;
  readonly fromPort?: string;                          // 省略时按消费者端口名匹配
  readonly lineageMatch?: readonly string[];           // 要求该产物 parents 包含本节点当前绑定指定端口的同一版本指针
}

export interface ExecStepNode {
  readonly kind: 'exec';
  /** 含外部 Agent CLI、确定性验证器/Evaluator、以及 Layer 2 进程内零子进程 builtin:router */
  readonly runner: { readonly id: string; readonly version: number };
  readonly config: Readonly<Record<string, unknown>>;
  readonly inputs: Readonly<Record<string, InputSpec>>;
  readonly outputs: Readonly<Record<string, PortSpec>>;
  readonly outcomes: readonly string[];                // 必填、非空、去重
  readonly writeScope?: string;                        // 单机单 Run 内写互斥作用域
  readonly activationMode?: 'auto' | 'explicit';       // 默认 'auto'；仅控制启动时机，不豁免静态必填检查
}

export interface GateNode {
  readonly kind: 'gate';
  readonly inputs: Readonly<Record<string, InputSpec>>;
  readonly checklistRef?: AssetRef;
  readonly outcomes: readonly ('pass' | 'reject')[];   // 必填、非空、去重
  /** 审批 pass 时向后续节点重发布哪些冻结输入端口（默认发布全部 inputs 逻辑端口，锁定已审版本） */
  readonly publishApprovedInputs?: readonly string[];
  /** 可选：审批 reject 时若人工提供了类型化反馈产物（feedbackRef），发布到哪个逻辑端口（如 'rejection_feedback'） */
  readonly rejectFeedbackOutput?: { readonly port: string; readonly spec: PortSpec };
  readonly activationMode?: 'auto' | 'explicit';       // 默认 'auto'
}

export interface CallNode {
  readonly kind: 'call';
  readonly graphDigest: string;
  readonly inputMap: Readonly<Record<string, string>>;  // 子图输入端口 -> 父图逻辑端口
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
    readonly maxIterations: number;                    // 严格正整数 >= 1（含首轮与被中断轮，不含 Attempt 技术重试）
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
  readonly outcomes: Readonly<Record<string, { readonly outputs: Readonly<Record<string, PortSpec>> }>>;
  readonly entryNodeId: string;
  readonly nodes: Readonly<Record<string, NodeDef>>;
  readonly edges: readonly EdgeDef[];                  // 严格无环 DAG，无返工回边
}
```

### 3.2 不可变资产、产物、`EvaluationReport` 与 RSI 预埋契约

```ts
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
  readonly evaluator: { readonly id: string; readonly version: number; readonly envelopeDigest: string };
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
  readonly producerAttemptId: string | null;           // null 仅用于入口基线或外部人工反馈；Fork 历史原件严格保留原值
  readonly parents: readonly ArtifactPointer[];        // 扁平血缘指针
  readonly schemaRef?: string;
  readonly gitRef?: GitRefMeta;                        // kind === 'git-ref' 时必填
  readonly evalReport?: EvaluationReportPayload;       // kind === 'eval-report' 时必填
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
  readonly memories?: readonly AssetRef[];             // 显式注入的领域经验/启发式条目（按序固定）
  readonly inputs: readonly Binding[];
  readonly workspaceSpec?: Readonly<Record<string, unknown>>;
  readonly toolPermissions?: Readonly<Record<string, unknown>>;
  readonly lateBoundNotes?: readonly string[];         // 标出仓库规则、CLI 版本、宿主工具链等晚绑定项
  readonly payload: Readonly<Record<string, unknown>>;
}

```

以下跨 Run 契约由 `@adf/experiment` 导出。

```ts
export interface EvolutionProposal {
  readonly proposalId: string;
  readonly baselineBundleDigest: string;
  readonly proposedBundleDigest: string;
  readonly targetChangeSummary: string;
  readonly evidenceRunIds: readonly string[];
  readonly evalSpecDigest: string;
}

export interface EvalGateSpec {
  readonly gateId: string;
  readonly evalSpecDigest: string;
  readonly objectiveMetric: string;
  readonly direction: 'maximize' | 'minimize';
  readonly minImprovement: number;
  readonly requireBaselineHardGatePass?: boolean;      // 默认 true
}

export interface EvalGateVerdict {
  readonly gateId: string;
  readonly decision: 'accept' | 'reject';
  readonly reasonCode:
    | 'improved'
    | 'invalid_report'
    | 'eval_spec_mismatch'
    | 'baseline_hard_gate_failed'
    | 'proposed_hard_gate_failed'
    | 'missing_metric'
    | 'insufficient_improvement';
  readonly baselineScore?: number;
  readonly proposedScore?: number;
  readonly delta?: number;
  readonly message: string;
}
```

### 3.3 运行态投影、调用路径冻结前缀与检查点

```ts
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
  readonly graphPath: readonly GraphPathStep[];        // [] 表示根图
  readonly entryNodeId: string;
  /** 已执行节点 ID -> 规范化语义摘要（对 Call/Loop 排除可随下游草稿变化的子图 digest 字段） */
  readonly executedNodes: Readonly<Record<string, { readonly kind: NodeDef['kind']; readonly semanticDigest: string }>>;
  /** 已走过的有向边 */
  readonly traversedEdges: readonly { readonly id: string; readonly from: string; readonly outcome: string; readonly to: EdgeTarget }[];
}

export interface ForkOrigin {
  readonly sourceRunId: string;
  readonly ancestorRunIds?: readonly string[];
  readonly sourceCheckpointId: string;
  readonly sourceEventSeq: number;
  readonly sourceBundleDigest: string;
  readonly proposalId?: string;
}

export interface RunBaselineSnapshot {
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
  readonly completedNodeOrder: readonly string[];      // 有序已完成激活 ID（DAG 永不截断）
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
  readonly iteration: number;                          // 0 表示基线候选，>= 1 表示搜索轮次
  readonly iterationFrameId: string | null;
  readonly candidateRef: ArtifactRef;
  readonly reportRef: ArtifactRef;
  readonly hardGatePassed: boolean;
  readonly eligibleForIncumbent: boolean;              // hardGatePassed === true 且目标指标为有限数
  readonly objectiveScore?: number;
  readonly recordedSourceRunId: string;                // 明确 recordedEventSeq 所属历史流
  readonly recordedEventSeq: number;
}

export interface LoopIterationRecord {
  readonly iteration: number;
  readonly frameInstanceId: string;
  readonly status: 'running' | 'completed' | 'aborted';
  readonly entryCarry: Readonly<Record<string, ArtifactRef>>; // 该轮入轮时的 carry 快照（用于打断续轮恢复）
  readonly bodyOutcome?: string;
  readonly endReason?: 'continue' | 'early_stop' | 'target_met' | 'budget_exhausted' | 'aborted_by_control';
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
  readonly currentAttemptId?: string;                  // kind === 'exec'（仅指向本 Run 内 Attempt）
  readonly gate?: GateState;                           // kind === 'gate'
  readonly childFrameInstanceId?: string;              // kind === 'call'
  readonly loopActivationId?: string;                  // kind === 'loop'
  readonly producedArtifacts: Readonly<Record<string, ArtifactRef>>;
}

export interface AttemptBase {
  readonly id: string;
  readonly createdSeq: number;                         // 等于对应 AttemptCreated.eventSeq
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
  | (AttemptBase & { readonly status: 'cancelled'; readonly cancelReason: string; readonly compiledContext?: CompiledEnvelope })
  | (AttemptBase & { readonly status: 'waiting_write_lock'; readonly compiledContext: CompiledEnvelope })
  | (AttemptBase & { readonly status: 'running'; readonly compiledContext: CompiledEnvelope })
  | (AttemptBase & { readonly status: 'stopping'; readonly compiledContext: CompiledEnvelope; readonly stopReason: string })
  | (AttemptBase & { readonly status: 'stopped'; readonly compiledContext: CompiledEnvelope; readonly stopReason: string })
  | (AttemptBase & { readonly status: 'succeeded'; readonly compiledContext: CompiledEnvelope; readonly outcome: string; readonly outputs: Readonly<Record<string, ArtifactRef>> })
  | (AttemptBase & { readonly status: 'failed'; readonly compiledContext: CompiledEnvelope; readonly error: string });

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
  readonly targetFrameId: string;                      // 该切点当前所在帧
  readonly completedNodeId: string;
  readonly completedActivationId: string;
  readonly completedOutcome: string;
  readonly routedEdgeId: string;
  readonly nextTarget: EdgeTarget;
  /** 仅当位于根帧且 nextTarget.kind === 'graph_outcome'（即整个根 Run 结束）时为 false；子帧/Loop 内 graph_outcome 仍为 true */
  readonly resumable: boolean;
  readonly effectiveArtifactsSummary: Readonly<Record<string, ArtifactPointer>>;
}

export interface AttemptAttribution {
  readonly runner: AttemptBase['runner'];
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
  /** Fork 导入时保留的只读历史 Attempt 归因索引，供切点出口结算核验（不含活跃状态与锁） */
  readonly inheritedAttemptAttributions?: Readonly<Record<string, AttemptAttribution>>;
}
```

### 3.4 信号、意图、输入输出与严格判别联合 `KernelEvent`

```ts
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
  readonly sourceEvents: readonly KernelEvent[];       // 源 Run 已提交事件流（可为完整流，内核自动截断至 checkpoint.sourceEventSeq）
  readonly checkpointId: string;
  readonly draftBundle: WorkflowBundle;
  readonly proposalId?: string;
  /** 仅缺省（undefined）时默认为 'debug'，绝不静默继承源 Run 的 'production' */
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
      readonly outcome: { readonly accepted: false; readonly code: string; readonly message: string };
      readonly diagnostics: readonly ForkDiagnostic[];
      readonly events: readonly [];
      readonly intents: readonly [];
      readonly waitingReasons: readonly [];
    };

export type AttemptReportedSignal =
  | { readonly id: string; readonly kind: 'AttemptReported'; readonly attemptId: string; readonly state: 'compiled'; readonly compiledContext: CompiledEnvelope }
  | { readonly id: string; readonly kind: 'AttemptReported'; readonly attemptId: string; readonly state: 'compile_failed'; readonly error: string }
  | { readonly id: string; readonly kind: 'AttemptReported'; readonly attemptId: string; readonly state: 'succeeded'; readonly outcome: string; readonly outputs: Readonly<Record<string, ArtifactRef>> }
  | { readonly id: string; readonly kind: 'AttemptReported'; readonly attemptId: string; readonly state: 'failed'; readonly error: string }
  | { readonly id: string; readonly kind: 'AttemptReported'; readonly attemptId: string; readonly state: 'stopped' };

export type FlowRequestedSignal =
  | { readonly id: string; readonly kind: 'FlowRequested'; readonly actorId: string; readonly action: 'submit'; readonly targetActivationId: string; readonly reason?: string }
  | { readonly id: string; readonly kind: 'FlowRequested'; readonly actorId: string; readonly action: 'retry_step'; readonly targetActivationId: string; readonly failedAttemptId: string; readonly reason?: string }
  | {
      readonly id: string;
      readonly kind: 'FlowRequested';
      readonly actorId: string;
      readonly action: 'abort_iteration';
      readonly expectedIterationFrameId: string;
      readonly feedbackRef?: ArtifactRef;
      readonly reason?: string;
    }
  | { readonly id: string; readonly kind: 'FlowRequested'; readonly actorId: string; readonly action: 'cancel'; readonly reason?: string };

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
      readonly feedbackRef?: ArtifactRef;              // 仅 reject 且 GateNode 声明了 rejectFeedbackOutput 时允许提供
    }
  | AttemptReportedSignal
  | FlowRequestedSignal;

export interface AdvanceMeta {
  readonly now: string;
}

export type ActionIntent =
  | { readonly id: string; readonly kind: 'compile'; readonly attemptId: string; readonly runner: { readonly id: string; readonly version: number }; readonly config: Readonly<Record<string, unknown>>; readonly bindings: readonly Binding[]; readonly bindingDigest: string }
  | { readonly id: string; readonly kind: 'start'; readonly attemptId: string; readonly envelope: CompiledEnvelope }
  | { readonly id: string; readonly kind: 'stop'; readonly attemptId: string; readonly reason: string }
  | { readonly id: string; readonly kind: 'notify_gate'; readonly gateInstanceId: string; readonly nodeId: string; readonly bindingDigest: string };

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
  | { readonly nextStatus: 'succeeded'; readonly outcome: string; readonly outputs: Readonly<Record<string, ArtifactRef>> }
  | { readonly nextStatus: 'failed'; readonly error: string };

export type KernelEvent =
  | (KernelEventBase & {
      readonly kind: 'RunInitialized';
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
  | (KernelEventBase & { readonly kind: 'FrameClosed'; readonly frameInstanceId: string; readonly status: 'exited' | 'aborted'; readonly exitedOutcome?: string })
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
  | (KernelEventBase & { readonly kind: 'GateOpened'; readonly activationId: string; readonly gate: GateState })
  | (KernelEventBase & { readonly kind: 'GateClosed'; readonly gateInstanceId: string; readonly status: 'cancelled' })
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
  | (KernelEventBase & { readonly kind: 'LoopCandidateRecorded'; readonly loopActivationId: string; readonly candidate: LoopCandidateRecord; readonly nextIncumbentIndex: number | null })
  | (KernelEventBase & { readonly kind: 'LoopClosed'; readonly loopActivationId: string; readonly status: 'completed' | 'cancelled'; readonly stopReason: NonNullable<LoopActivation['stopReason']>; readonly outcome?: string })
  | (KernelEventBase & { readonly kind: 'AttemptCreated'; readonly attempt: Extract<Attempt, { status: 'pending_compile' }> })
  | (KernelEventBase & { readonly kind: 'AttemptTransitioned'; readonly attemptId: string } & AttemptTransitionedPayload)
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
```

---

## 4. 事件归约表与核心状态机语义

### 4.1 17 类事件精确归约表（`applyEvents`）

所有事件均更新 `eventSeq = event.eventSeq`、`idSeq = event.idSeqAfter`，绝不产生任何 `ActionIntent`：

| 事件 | 对 `RunFactsProjection` 的确定性更新 |
|---|---|
| `RunInitialized` | 初始化 `runId, status:'running', bundle, baseline, rootFrameId`，导入 `forkRestored`（如有），初始化空 `attempts/writeLocks/checkpoints/recordedDecisions` |
| `RunTerminated` | 设置 `status, completedOutcome?, terminationCode?, terminationMessage?` |
| `FrameEntered` | 写入 `frames[frame.frameInstanceId] = frame`；若存在 `parentActivationId`，由对应的 `ActivationUpdated` 维护反向指针 |
| `FrameClosed` | 更新 `frames[id].status, exitedOutcome?`，清除 `currentActivationId = null` |
| `ActivationEntered` | 写入 `activations[activation.activationId]`，并设置所属帧 `currentActivationId = activation.activationId` |
| `ActivationUpdated` | 按省略保留原则合并字段；若 `status` 首次进入 `'completed'`，向所属帧 `completedNodeOrder` 追加一次 `activationId` 且若 `currentActivationId === activationId` 则置 `null`；进入 `'cancelled'` 仅置 `currentActivationId = null` 不入 `completedNodeOrder` |
| `GateOpened` | 设置 `activations[activationId].gate = gate` |
| `GateClosed` | 定位含该 `gateInstanceId` 的激活，将 `gate.status` 置 `'cancelled'` |
| `DecisionAccepted` | 定位对应激活，设置 `gate.status = 'decided', gate.decision = decision`，并写入 `recordedDecisions[decision.decisionId] = decision` |
| `LoopOpened` | 写入 `loopActivations[loop.loopActivationId] = loop` |
| `LoopIterationStarted` | 设置 `loop.startedIterations = iteration.iteration`、`loop.currentCarry = nextCarry`，向 `loop.iterations` 追加 `iteration` |
| `LoopIterationClosed` | 更新 `loop.iterations` 中对应轮次的 `status, bodyOutcome?, endReason, abortFeedbackRef?` |
| `LoopCandidateRecorded` | 向 `loop.candidates` 追加 `candidate`，更新 `loop.incumbentIndex = nextIncumbentIndex` |
| `LoopClosed` | 更新 `loop.status, stopReason, outcome?` |
| `AttemptCreated` | 写入 `attempts[attempt.id] = attempt` |
| `AttemptTransitioned` | 按 `nextStatus` 构造新 `Attempt`：进入 `'running'` 且有 `writeScope` 时写入 `writeLocks[writeScope] = attemptId`；进入 `'succeeded'/'failed'/'stopped'` 时若 `writeLocks[writeScope] === attemptId` 则删除该键 |
| `CheckpointRecorded` | 写入 `checkpoints[checkpoint.checkpointId] = checkpoint` |

### 4.2 统一两阶段 `advance` 提交与写锁授予

1. **阶段 1 · 业务结算、帧/循环收束与编译落盘**：
   - `pending_compile` 收到有效 `AttemptReported(compiled)`（校验 `plugin`、`inputs` 绑定摘要、`envelopeDigest` 复算匹配）：
     - 若节点**无 `writeScope`**：直接转 `running` 并发 `start`；
     - 若节点**有 `writeScope`**：统一先落 `AttemptTransitioned(waiting_write_lock, compiledContext)`，交由阶段 2 统一竞争授锁（彻底消除空闲直启与队列排序冲突）。
   - `running` 收到合法 `AttemptReported(succeeded)`：先校验 `outcome ∈ node.outcomes`、`outputs` 与 `node.outputs` 键集合完全一致（无缺失无多余）、各产物 `kind`/`schemaRef`/`gitRef`/`evalReport`（含有限指标）合法且 `producerAttemptId === attemptId`；合法则落 `AttemptTransitioned(succeeded)` 释放写锁，再执行图推进（`advanceFromTarget`）。
   - `running` 收到 `failed`：落 `failed` 释放写锁，留原步骤等待 `retry_step`（不增 Loop 预算）；`retry_step` 校验当前活跃帧/激活且匹配 `failedAttemptId`（状态为 `failed` 或 `compile_failed`），复用冻结绑定建新 Attempt。
   - `stopping` 仅受理 `AttemptReported(stopped)` 释放写锁（**终态 Run 亦受理**）；迟到 `succeeded`/`failed` 返回 `stale_attempt`，零推进、不放锁。
2. **阶段 2 · 最终有效写锁授予（仅当 `run.status === 'running'`）**：
   - 按 `writeScope` 字典序遍历全部空闲锁，从仍有效（所属帧 `active`、所属激活 `active` 且 `currentAttemptId === attempt.id`）且处于 `waiting_write_lock` 的候选中按 `attempt.createdSeq` 升序选出唯一队首，转 `running` 占锁并发 `start`。

### 4.3 `LoopNode`、`EvaluationReport` 配对与 `best_evaluated` 精确判定

1. **输入组装与 `carry` 转移**：
   - `inputMap`、`carry`、`injectIncumbentCandidatePort`、`injectIncumbentReportPort` 的 body 目标键两两不相交；
   - 首轮（`iteration = 1`）：`frozenParentInputs ∪ initialSeeds ∪ (若基线合法则注入基线 incumbent)`；
   - 正常续轮：按本次 `continueOutcome` 重建 `carry`（未配置的可选键省略），合并 `frozenParentInputs` 与当前 `incumbent`（若存在）；
   - 打断续轮（`abort_iteration`）：先校验 `feedbackRef` 类型兼容性（若存在接收键且类型不匹配，封存前整条拒绝）；从被打断轮的 `entryCarry` 复制并用 `feedbackRef` 覆盖声明了 `acceptAbortFeedback: true` 的键，合并 `frozenParentInputs` 与当前 `incumbent`。
2. **M-A 候选与评测报告配对（保留生成器原件血缘）**：
   - 生成器节点 `G` 只发布 `candidate`（`producerAttemptId === G_attempt`）；评测器节点 `E` 只发布 `report`（`producerAttemptId === E_attempt`）；
   - 当本轮 body 抵达 `graph_outcome(bodyOutcome)` 时，统一调用 `resolveGraphOutputs(facts, iterFrameId, bodyOutcome)` 解析得到 `candidateRef = bodyOutputs[candidateBodyPort]` 与 `reportRef = bodyOutputs[reportBodyPort]`：
     - 校验 `reportRef.kind === 'eval-report'` 及 `evalReport` 完整且指标为有限数；
     - 校验 `evalReport.evalSpecDigest === selection.evalSpecDigest`；
     - 校验 `evalReport.candidatePointer` 与 `candidateRef` 按 `{ id, version, digest }` 逐字段相等；
     - 归因核验：若 `candidateRef.producerAttemptId` 属于本 Run 已知 Attempt（或 `inheritedAttemptAttributions`），核对 `evalReport.generatorEnvelopeDigest === attempt.envelopeDigest`；若 `reportRef.producerAttemptId` 属于本 Run 已知 Attempt（或 `inheritedAttemptAttributions`），同时核对 `evalReport.evaluator.id === attempt.runner.id`、`evalReport.evaluator.version === attempt.runner.version` 与 `evalReport.evaluator.envelopeDigest === attempt.envelopeDigest`；
     - 若任一校验失败，在同一事件批内（已完成 Attempt 与放锁事实保留！）关闭活跃链并落 `RunTerminated(failed, code: 'eval_spec_mismatch' | 'eval_candidate_mismatch' | 'eval_attribution_mismatch')`，不登记该候选、不发新意图。
3. **`best_evaluated` 唯一优先级表**（先登记本轮候选/报告并更新 `incumbentIndex`：仅 `hardGatePassed === true` 且目标指标有限可参选；严格更优才替换，同分保留较早轮次；基线为第 0 号候选仍启动首轮）：

| 自上而下首个满足条件 | `stopReason` | Loop 父图 `outcome` | 发布产物 |
|---|---|---|---|
| 本轮 `hardGatePassed === true` 且更新后存在合格 `incumbent` 满足已配置 `targetThreshold`（`maximize` 用 `>=`，`minimize` 用 `<=`） | `'target_met'` | `'target_met'` | `incumbent.candidateRef` 原件 + `incumbent.reportRef` |
| 正常 body 命中 `stopOutcomes` | `'early_stop'` | 有胜者 `'completed_with_incumbent'`；无胜者 `'no_valid_candidate'` | 有胜者发布原件+报告；无胜者 `{}` |
| 预算耗尽（含末轮 `abort_iteration`） | `'budget_exhausted'` | 有胜者 `'completed_with_incumbent'`；无胜者 `'no_valid_candidate'` | 有胜者发布原件+报告；无胜者 `{}` |
| 均未满足 | — | 开启 `startedIterations + 1` | — |

4. **`last_or_early_exit` 退出**：命中 `stopOutcome` 按 `outputMaps[stopOutcome]` 转发；正常继续达上限走 `'budget_exhausted'` 按 `outputMaps['budget_exhausted']` 转发；末轮被 `abort_iteration` 耗尽走 `'aborted_exhausted'`（发布 `{}`）。

### 4.4 外层 `abort_iteration`、整 Run `cancel` 与 Gate 决策
- **递归关闭后代确定顺序（外层打断 / `cancel` / 致命错误共用）**：从最深子帧向外至目标帧（逆创建序），依次关闭开放 Gate（`GateClosed(cancelled)`）、取消 `pending_compile`/`waiting_write_lock` Attempt（`cancelled`）、令 `running` Attempt 转 `stopping` 并发一次 `stop`（已有 `stopping` 保持不变）、关闭内层未完结 `LoopIteration` 与内层 `LoopActivation(cancelled)`、关闭子帧（`FrameClosed(aborted)`）与当前激活（`ActivationUpdated(cancelled)`）。**仅被定向打断的目标 Loop 有资格按剩余预算开下一轮。**
- **Gate 决策顺序**：① 按 `decisionId` 查 `recordedDecisions`（规范化业务载荷含 `gateInstanceId, bindingDigest, actorId, outcome, reason, feedbackRef` 相同 → 幂等返回零事件零 ID 消耗；不同 → `idempotency_conflict`）；② 校验 Run 为 `running`、Gate 仍 `open` 且所属帧链全活跃（否则 `stale_gate`）；③ 校验 `bindingDigest` 匹配（`binding_digest_mismatch`）与 `outcome ∈ gateNode.outcomes`（`invalid_outcome`）；④ 若为 `reject` 且提供 `feedbackRef`，校验已声明 `rejectFeedbackOutput` 且类型兼容并发布到该端口；若为 `pass`，按 `publishApprovedInputs` 发布冻结绑定。

### 4.5 静止检查点、`advanceFromTarget` 与支持 Fork-of-Fork 的 `initFork`
1. **检查点位置**：在任意活跃帧中节点激活完成、确定 `routedEdgeId` 与 `nextTarget`、且 Run 内无任何 `running`/`stopping` Attempt 时，**在执行 `advanceFromTarget(frame, nextTarget)` 之前**同步记录 `CheckpointRecorded`（`sourceEventSeq` 即该事件序号）。根帧且 `nextTarget.kind === 'graph_outcome'` 标 `resumable: false`，其余（含子帧/Loop 内 `graph_outcome`）均为 `resumable: true`。
2. **共用推进函数 `advanceFromTarget(frame, target)`**（普通运行与 `initFork` 共用）：
   - `target.kind === 'node'`：校验/进入该节点（遵守 `activationMode: 'explicit'` 建 `awaiting_submit`）；
   - `target.kind === 'graph_outcome'`：调用 `resolveGraphOutputs(frame, target.outcome)`，若是根帧则落 `RunTerminated(completed)`；若是 `Call` 子帧则转发映射产物给父激活并继续推进父图；若是 `Loop` 迭代帧则执行本轮结算与下一轮/退出推进。
3. **`initFork({ newRunId, sourceEvents, checkpointId, draftBundle, proposalId?, runMode? }, meta)` 5 步**：
   - **模式准入**：仅当 `runMode === undefined` 时默认目标模式为 `'debug'`；显式 `null`、其他非法值或读取 `runMode` 抛异常均返回 `invalid_fork_run_mode`。源事实重放后，若源为 `'debug'` 且目标为 `'production'`，返回 `fork_mode_escalation`（含多代 Fork-of-Fork）。两种拒绝均返回对应 diagnostics、零事件、零意图。接受时显式将目标模式写入 `RunInitialized.baseline.runMode`；历史事件仍按原有模式重放，不改变源 Run。
   1. `validateBundle(draftBundle)`（校验失败直接返回 `ForkDiagnostic`）；
   2. 核验 `sourceEvents` 从唯一 `RunInitialized` 起 `eventSeq` 连续，找到 `checkpointId` 对应的 `CheckpointRecorded`，仅取 `eventSeq <= checkpoint.sourceEventSeq` 的前缀执行 `applyEvents(null, prefix)` 得到权威 `sourceFacts`；校验 `checkpoint.resumable === true` 且无在途 Attempt/未决 Gate；
   3. **基于 `graphPath` 的前缀语义防篡改核验**：从 `(source.bundle.entry, draft.entry)` 沿每个已执行前缀记录（包含 `sourceFacts.inheritedFrozenPrefixes` 与本源 Run 所有已执行/已退出/已打断帧提取的 `FrozenPrefixRecord`）的 `graphPath` 配对草稿图，核验入口、已执行节点规范化语义摘要（对 `Call`/`Loop` 仅冻结除子图 digest 外的配置与映射，**允许修改尚未执行的节点 `C` 导致子图与父图 `graphDigest` 级联变化**）、以及已走边完全一致；不兼容返回 `fork_prefix_incompatible` 及精确 `{ graphPath, nodeId }`；
   4. 重映射活跃帧链、已完成激活（保留有序 `completedNodeOrder` 与完整 `producedArtifacts`）和活跃 `LoopActivation`（保留 `candidates`、`recordedSourceRunId`、`incumbentIndex`、`currentCarry` 与预算）至 `newRunId` 全新 ID 空间，合并新旧冻结前缀写入 `ForkRestoredSnapshot`（历史产物原封保留 `producerAttemptId`/`parents`/`digest`）；
   5. 调用 `advanceFromTarget(remappedTargetFrame, checkpoint.nextTarget)` 试绑定/推进：若目标节点试绑定失败（如草稿新增的 `lineageMatch` 与历史原件不匹配），返回 `fork_input_incompatible` 与精确 `{ graphPath, nodeId, port }`；成功则产出 `RunInitialized(forkRestored)` + 后续推进事件与意图（`idSeqAfter` 覆盖全部确定性重映射与新 ID 消耗）。

### 4.6 `@adf/experiment` 的 `evaluateEvalGate` 固定判定优先级

首先校验规格：gateId、objectiveMetric 和 evalSpecDigest 必须为非空字符串，direction 为 maximize 或 minimize，minImprovement 为有限非负数，可选 requireBaselineHardGatePass 为布尔值。非法规格抛出 TypeError。Runtime 额外要求 evalSpecDigest 是 SHA-256 并核验清单与 CAS。合法规格沿用以下七种结果码；零提升阈值允许平分。
按顺序检查：① 确认双方均为 `kind === 'eval-report'` 且含合法 `evalReport`（否则 `invalid_report`）；② 校验双方 `evalSpecDigest === spec.evalSpecDigest`（否则 `eval_spec_mismatch`）；③ 若 `spec.requireBaselineHardGatePass ?? true` 为真且基线 `hardGatePassed === false` → `baseline_hard_gate_failed`；④ 提案 `hardGatePassed === false` → `proposed_hard_gate_failed`；⑤ 双方 `metrics[spec.objectiveMetric]` 均为有限数（否则 `missing_metric`）；⑥ 按方向比较净提升（`maximize` 为 `proposed - baseline`，`minimize` 为 `baseline - proposed`；若差值因极端有限数溢出为非有限值则安全判定方向并省略 `delta` 字段以保证可 JSON 序列化），满足 `>= spec.minImprovement` 返回 `accept / improved`，否则 `reject / insufficient_improvement`。

---

## 5. 静态校验规则（`validateBundle`）

1. **摘要与结构**：`irVersion === 'wf.ir/v1'`、`bundleDigest === computeBundleDigest(bundle)`、每个 `graphs[key]` 满足 `key === computeGraphDigest(graph)`、`entry ∈ graphs`、所有 `CallNode.graphDigest` 与 `LoopNode.bodyGraphDigest` 均存在于 `graphs`、每图 `entryNodeId ∈ nodes`。
2. **严格无环 DAG 与嵌套深度 ≤ 3**：每张 `GraphDef` 的 `edges` 拓扑排序严格无环；由 `CallNode` + `LoopNode` 构成的图引用图无环且嵌套深度 ≤ 3。
3. **穷尽唯一出边**：每个节点的所有合法 `(nodeId, outcome)` **恰好有 1 条出边**；`EdgeTarget` 引用的节点或图出口必须存在。
4. **`LoopNode` 严格校验**：`budget.maxIterations` 为正整数；`continueOutcomes` 与 `stopOutcomes` 互斥且并集等于 `Object.keys(bodyGraph.outcomes)`，且不含保留名 `'budget_exhausted'`/`'aborted_exhausted'`；`inputMap`、`carry`、`injectIncumbent*` 目标键两两不相交且均为 `bodyGraph.inputs` 声明端口；`injectIncumbent*` 与无种子 `carry` 目标键在 `bodyGraph.inputs` 中必为 `required: false`；`acceptAbortFeedback: true` 至多 1 个；分别证明**首轮、每个 `continueOutcome` 正常续轮、以及打断续轮**均满足 `bodyGraph` 全部必填输入；`best_evaluated` 校验 `bestCandidateParentPort !== bestReportParentPort`、`evalSpecDigest`/`objectiveMetric` 非空、每个 `bodyGraph.outcomes` 均含合法 `candidateBodyPort` 与 `reportBodyPort('eval-report')`、基线端口成对声明；`last_or_early_exit` 校验 `outputMaps` 覆盖全部 `stopOutcomes` 与 `'budget_exhausted'` 且端口类型合法。
5. **全路径必达交集数据流分析**：
   - 从 `entryNodeId` 标记可达节点集，仅用**可达入边**在汇合点求交集（死节点不污染可达保证集）；
   - 区分**必达端口集**与**所有可能覆盖该端口的候选类型集合**（检测可选同名输出遮蔽造成的类型不兼容）；
   - **所有节点（含 `activationMode: 'explicit'`）均执行相同必填输入与 `Call`/`Loop` 父映射检查**；验证 `fromPort`、`schemaRef` 兼容、`lineageMatch` 无环且引用同节点已声明端口；验证每条抵达 `graph_outcome(o)` 的路径均提供 `graph.outcomes[o].outputs` 全部声明端口且类型匹配。

---

## 6. Stage 1 黄金验收与完整反例测试矩阵（`fixtures/`）

Stage 1 合并前必须在 `pnpm --filter @adf/kernel test` 100% 确定性通过以下全部用例：

### 6.1 核心标杆场景（M-A ～ M-D）
- **M-A（编译器四轮寻优交付 `C3` 原件）**：`G` 产候选、`E` 只产报告；`1.10× (C1)` → `0.95× (C2)` → `1.35× (C3)` → `C4 源码编译失败 (hardGatePassed: false)`，预算耗尽退出 `'completed_with_incumbent'`，经 `resolveGraphOutputs` 取回 `C3` 原件（保留第 3 轮 `producerAttemptId`/`parents`）与 `R3`，`projectTrajectory` 完整记录四轮与两次 `Incumbent` 变更。
- **M-B（Workflow 内嵌 Loop + 跨两级摘要变化的 Loop 内 Fork + 手写 RSI 提案）**：`准备基线(带第 0 号基线) → Loop(生成 B → 评测 → builtin:router C) → 消费胜者`：① 准备完成检查点 Fork 挂手写 `EvolutionProposal` 改 Prompt/`memories[]` 经 `evaluateEvalGate` 分别验证 `accept` 与 `reject`；② 第 1 轮 `B` 完成后 Fork 修改尚未执行的 `C`（验证级联改变 `bodyGraphDigest` 与父图摘要仍合法通过，且继承第 0 号 `Incumbent`），原 Run 独立推进零污染。
- **M-C（个人 SDD 嵌套循环 + 人工断点）**：外层 `Loop(设计 → Gate → 内层 Loop(实现 → 自动验证))`，验证 Gate 驳回带 `feedbackRef` 经 `rejectFeedbackOutput` 传入外层第 2 轮且天然隔离旧实现，内层验证失败经 `carry` 修复不重跑设计。
- **M-D（静态子图二次复用 + 版本隔离重放）**：同一子图被两处 `CallNode` 复用，子图发 v2 后离线重放旧 Run 100% 一致。

### 6.2 必过边界与反例集（T-01 ～ T-19）
1. **T-01 全军覆没 & 基线守底 & 无基线首轮注入**：4 轮全败退 `'no_valid_candidate'`；有合格第 0 号基线时 4 轮均劣于基线仍交付第 0 号基线；无基线首轮 `injectIncumbent*` 缺席不报错。
2. **T-02 同分决胜 & 末轮达标 & 硬门失败命中 `stopOutcome`**：同分留早轮；末轮达标先更新 `Incumbent` 再判 `target_met`；本轮 `hardGatePassed=false` 却命中 `stopOutcome` 时，`stopReason === 'early_stop'`（有旧胜者返 `'completed_with_incumbent'`，无胜者返 `'no_valid_candidate'`，绝不假报 `'target_met'`）。
3. **T-03 错绑报告与跨口径污染先放锁再终结**：`eval_candidate_mismatch` / `eval_spec_mismatch` / `eval_attribution_mismatch` 在 body 出口先保留合法完成的 Attempt 与释放写锁，再同批落 `RunTerminated(failed)`，零悬空锁；覆盖 `evaluateEvalGate` 全部 7 种 `reasonCode`。
4. **T-04 跨轮作用域天然隔离 & Gate `rejectFeedbackOutput`**：外层第 2 轮拿不到第 1 轮旧 `impl1`，仅收到显式 `feedbackRef`。
5. **T-05 嵌套中段定向打断外层 Loop + 崩溃重放 + 迟到回调**：内层全部后代帧/Loop/Gate 确定性封存、运行中 Attempt 仅发一次 `stop`、重放后迟到 `succeeded` 返回 `stale_attempt`，新外层第 2 轮仅启动 1 次并收到 `feedbackRef`。
6. **T-06 停写确认与统一阶段 2 写锁队列**：`pending_compile → compiled` 有锁者先入 `waiting_write_lock` 再由阶段 2 按 `createdSeq` 授锁；`stopping` 迟到 `succeeded` 不放锁，`stopped` 放锁唤醒队首；队首取消则跳过。
7. **T-07 编译期打断/取消零 `start` 意图** & `compile_failed` 零 `start` 意图。
8. **T-08 终态 Run 收尾例外**：`cancel` 后仍受理旧 `stopping → stopped` 放锁，零新唤醒。
9. **T-09 Gate 幂等、冲突与重入隔离**：先按 `decisionId` 查规范化业务载荷（同键同载零事件零 ID 消耗、同键异载 `idempotency_conflict`），旧页新键返 `stale_gate`。
10. **T-10 技术重试不占 Loop 预算 & `explicit` 启动时机**：`retry_step` 支持 `failed`/`compile_failed` 不增轮次；`explicit` 节点等 `submit` 恰好启动一次。
11. **T-11 末轮 `abort_iteration` 走 `aborted_exhausted`**：`last_or_early_exit` 在 `maxIterations = 1` 尚未产 `summary` 时被打断，干净走零输出 `'aborted_exhausted'` 出口；`best_evaluated` 末轮打断保留已有 `Incumbent` 走 `'completed_with_incumbent'`。
12. **T-12 子图出口 `graph_outcome` 检查点 Fork**：在子帧/Loop 内最后一个节点完成（`nextTarget.kind === 'graph_outcome'`）的静止切点发起 `initFork`，验证无缝向上执行 Call 返回 / Loop 结算并推进父图（且同一轮只登记一次候选/预算）。
13. **T-13 Fork 再 Fork（Fork-of-Fork）前缀延续校验**：`Run1 → Fork → Run2 → Fork → Run3`，验证 `Run3` 仍拒绝篡改 `Run1` 已执行前缀或评分口径。
14. **T-14 篡改前缀与入口血缘不兼容的 Fork 拒绝（拆分检验）**：① 暗改已完成节点配置或 `evalSpecDigest` 返 `fork_prefix_incompatible`；② 静态坏草稿返 `validateBundle` 诊断；③ 静态合法但新增 `lineageMatch` 与冻结历史原件不匹配返 `fork_input_incompatible` 并指明 `{ graphPath, nodeId, port }`；④ 终态检查点返 `fork_terminal_checkpoint`。
15. **T-15 菱形 DAG 汇合 & 全路径交集 & 死节点隔离 & 类型遮蔽**：双支均产兼容端口通过；单支缺失报 `missing_input_on_path`；不可达死节点不破坏合法汇合；可选同名不同类型输出遮蔽报错。
16. **T-16 静态校验坏图负向集**：`graphs[key]` 摘要不匹配、图内环、递归/4 层嵌套、缺/重出边、`Loop` 目标键重叠、`injectIncumbent*` 非 optional、`stopOutcomes` 与保留名冲突、`maxIterations <= 0` 全部拦截。
17. **T-17 逐批重启全投影深相等 + 跨语言摘要黄金向量**：每个关键 `advance` 批次后从零 `applyEvents(null, allEvents)` 重建，同时断言**完整 `RunFactsProjection` 深度相等**以及喂入同一后续信号后的 `outcome`/`events`/`intents`/`waitingReasons` 与下一批 ID 100% 字节级一致；附带 Canonical JSON + SHA-256 跨语言黄金向量。
