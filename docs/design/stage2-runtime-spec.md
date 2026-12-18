# ADF（Agent Driver Framework）Stage 2 运行时、插件与跨语言协议详细设计规格

> 历史设计：以下说明记录旧 Driver 时代的方案，不作为当前运行时或接口规格。
> 当前行为见[原生工作流架构](../architecture/native-workflow.md)；旧版本复现见[固定归档](../engineering/legacy-archive.md)。

> **文档状态**：`Stage 2 Detailed Specification (v1.1 · Council-Reviewed & Converged)`  
> **适用范围**：`@adf/plugin-sdk`、`@adf/protocol`、`@adf/runtime`、`@adf/cli`（含本地 `127.0.0.1` Web 调试视图）及 Stage 1 前置微步（`InitForkInput.runMode` 与只读投影导出）。  
> **上游基准**：[产品蓝图](../prd/agent-driver-v1.md) · [架构概设](../architecture/agent-driver-v1.md) · [Stage 1 Pure Kernel 详细规格](./stage1-kernel-spec.md) · [编码与可读性规范](../engineering/coding-standards.md)

---

## 1. 目标、原则与范围边界

Stage 2 在不向 Pure Kernel 新增任何调度状态的前提下，把 Stage 1 的纯函数状态机落成**单人、单机、可嵌入、可崩溃恢复、可免模型预览 Diff 的本地 Agent Driver 运行时**，并在 **2A** 用一条真实编译器优化链路提前实测跨语言宿主边界。

### 1.1 五条硬原则
1. **Pure Kernel 零新增调度状态**：`@adf/kernel` 继续保持零外部运行时依赖（`dependencies: {}`，严禁 `node:*`、`Date.now()`、`Math.random()`、全局 `crypto`）。Stage 2 仅同步一项前置内核契约收敛（§2 `InitForkInput.runMode` + 导出已有只读投影函数），不增加任何运行时观测态。
2. **CLI / stdio / Web 单一命令真相**：三个入口共用同一 `DriverService` 命令处理器，共享幂等键、事务提交、权限隔离与停止语义，禁止各写一套调度或恢复逻辑。
3. **单数据目录单写者**：每个规范化数据目录同一时刻只允许一个活跃 Driver 所有者持有 OS 排他锁、`node:sqlite` 写连接与进程监督权。注意：Kernel 的 `writeScope` 仅在单 Run 内互斥；跨独立 Run 的工作目录隔离或独占测量资源串行化由 Runtime 负责。
4. **评测归因与受控对照防作弊**：`EvaluationReport` 的归因字段与 `evalSpecDigest` 由 Runtime 依据冻结清单与事实独立校验并组装，不由外部脚本自报；`EvalGate` 受控对照必须核对运行前冻结的实验契约，防止事后挑轮或改阈值。
5. **先证实宿主边界，再铺开外围**：按 `2A → 2B → 2C` 三个可独立验收的切片渐进交付；在 **2A** 即用本地 Python 薄宿主 + 真实 `clang++` LLVM IR 优化与重编验证链路按事先登记的预算实测常驻 stdio 边界。

### 1.2 Stage 2 显式非目标（留待 Stage 3 或后续）
- 多人协作服务端、PostgreSQL、远端 Daemon 配对、团队权限系统、IM/工单同步；
- 独立 `@adf/web` 前端工程与重型构建工具链（Web 随 `@adf/cli` 提供零构建静态资源）；
- 阶段内 `steer` / `queue` / 交互式 PTY 接管（Stage 2 仅支持启动前编辑/预览/确认与单次非交互 `codex exec`）；
- 生产级 `production` Fork 交付与工作区冲突策略（Stage 2 运行时显式拒绝生产 Fork 请求）；
- 不可变 Blob / Git 私有 ref 的自动垃圾回收（GC）；
- 三语言完整 SDK 封装、AGY 适配器与最终 v1 协议冻结（留待 Stage 3）。

---

## 2. Stage 1 前置契约同步（Option C：`initFork` 的 `runMode` 与只读投影导出）

在开始 Stage 2A 编码前，先以独立小提交完成 `@adf/kernel` 的两项最小同步，使内核事实层与运行时查询彻底对齐且无需跨包深导入：

### 2.1 `InitForkInput.runMode` 契约
在 `packages/kernel/src/types.ts` 中扩展 `InitForkInput`：

```ts
export interface InitForkInput {
  readonly newRunId: string;
  readonly sourceEvents: readonly KernelEvent[];
  readonly checkpointId: string;
  readonly draftBundle: WorkflowBundle;
  readonly proposalId?: string;
  /** 目标 Fork Run 的执行模式；仅缺省（undefined）时默认为 'debug'，绝不静默继承源 Run 的 'production' */
  readonly runMode?: 'debug' | 'production';
}
```

### 2.2 内核准入与校验规则（`packages/kernel/src/fork.ts`）
1. **缺省值与类型校验**：
   - 仅当 `input.runMode === undefined` 时取 `targetRunMode = 'debug'`；
   - 显式传入 `null` 或非 `'debug' | 'production'` 的任意值，直接拒绝并返回 `code: 'invalid_fork_run_mode'`，零事件、零意图。
2. **禁止 `debug → production` 提权**：
   - 从重放后的源事实读取 `source.baseline.runMode`；
   - 若 `source.baseline.runMode === 'debug'` 且 `targetRunMode === 'production'`，内核直接拒绝，返回：
     - `outcome: { accepted: false, code: 'fork_mode_escalation', message: '...' }`
     - `diagnostics: [{ code: 'fork_mode_escalation', message: '...' }]`
     - 零事件、零意图。
   - 该规则对直接 SDK 调用及多代 Fork-of-Fork（`production → debug → production`）自动生效，防止携带调试草稿、调试产物或调试期 `Incumbent` 的前缀未经生产验证就升格为正式交付前缀。
3. **基线落盘与历史兼容**：接受 Fork 时，`RunInitialized.baseline.runMode` 显式写入 `targetRunMode`；历史已提交事件流仍按事件中原有 `runMode` 重放，完全向后兼容。

### 2.3 统一错误优先级与模式矩阵（Kernel × Stage 2 Runtime）

- **`DriverService.fork` 对外规则（单一无歧义优先级）**：完成参数类型校验（非法或显式 `null` 返回 `invalid_fork_run_mode`）后，凡合法枚举值 `runMode === 'production'`，**无论源 Run 是 `'production'` 还是 `'debug'`，Stage 2 运行时统一返回 `-32021 / production_fork_not_supported`**，不创建 Run，也不静默降级为 `'debug'`。
- **直接调用 `@adf/kernel` `initFork` 规则**：

| 源 Run `baseline.runMode` | 请求的 `input.runMode` | `@adf/kernel` `initFork` 裁决 | Stage 2 `DriverService.fork` 裁决 |
|---|---|---|---|
| `'production'` 或 `'debug'` | 缺省（`undefined`）或 `'debug'` | 允许，落盘 `baseline.runMode = 'debug'` | **开放**（强制走 §5.4 Debug 隔离） |
| `'production'` | `'production'` | 允许，落盘 `baseline.runMode = 'production'` | **统一拒绝**：`-32021 / production_fork_not_supported` |
| `'debug'` | `'production'` | **拒绝**：`fork_mode_escalation`（零事件/零意图） | **统一拒绝**：`-32021 / production_fork_not_supported` |
| 任意 | `null` 或其他非法值 | **拒绝**：`invalid_fork_run_mode` | **拒绝**：`invalid_fork_run_mode`（参数校验） |

### 2.4 只读辅助导出（消除跨包深导入与状态机复制）
在 `packages/kernel/src/index.ts` 同步导出两项现有纯函数（零新增状态、零行为变更）：
- `projectWaitingReasons(facts: RunFactsProjection): readonly WaitingReason[]`（封装现有 `waiting(facts)`，供重启后的 `inspect` 直接从重放事实投影等待原因）；
- `validCompiledEnvelope(value: unknown): value is CompiledEnvelope`（供 `@adf/plugin-sdk` 与 `@adf/runtime` 在提交前做结构预检，最终合法性仍以 `advance` 裁决为准）。

### 2.5 前置微步同步清单
- `packages/kernel/src/types.ts`、`packages/kernel/src/fork.ts`、`packages/kernel/src/transaction.ts`、`packages/kernel/src/index.ts`
- `docs/design/stage1-kernel-spec.md`（**§3.4 与 §4.5**，以及导出列表）
- `packages/kernel/tests/verifier-regressions.test.ts`（覆盖：① 生产源默认 Fork 落盘 `'debug'` 且源 Run 保持 `'production'`；② 生产源显式 `'production'` Fork 落盘 `'production'`；③ `debug → production` 与 `production → debug → production` 返 `fork_mode_escalation`；④ 显式 `null`/非法 `runMode` 返 `invalid_fork_run_mode`；⑤ `projectWaitingReasons` 与 `advance` 返回一致）。

---

## 3. Monorepo 包划分、依赖方向与单写者拓扑

### 3.1 六包单向依赖架构

| 包名 | 允许直接依赖的工作区包 | 核心职责 |
|---|---|---|
| `@adf/kernel` | 无（`dependencies: {}`） | 零依赖纯内核：IR、摘要、校验、`initRun`/`initFork`/`advance`/`applyEvents`、`projectTrajectory`、`projectWaitingReasons`、`resolveGraphOutputs`、`isEvaluationReportArtifact` |
| `@adf/experiment` | `@adf/kernel` | 跨 Run 提案与评测契约、规格校验、`evaluateEvalGate` 纯判定 |
| `@adf/plugin-sdk` | `@adf/kernel` | `RunnerPlugin` 接口、冻结编译输入、受限执行能力接口、结果与预览 Diff 类型、复用内核摘要工具 |
| `@adf/protocol` | `@adf/kernel`、`@adf/experiment`（仅类型引用公开 JSON 契约） | JSON-RPC 2.0 / NDJSON 线协议 DTO、方法清单、错误码、握手协商、双向帧长控制编解码与跨语言测试向量；通过注入命令处理器与 Runtime 解耦 |
| `@adf/runtime` | `@adf/kernel`、`@adf/experiment`、`@adf/plugin-sdk`、`@adf/protocol` | `DriverService` 命令核心、单写者 OS 排他锁与私有 Unix socket 服务、SQLite 6 表存储、Blob CAS、持久受管 Git 仓库、工作区与 Debug 隔离、POSIX 进程组监督、崩溃恢复、首批 4 个内置插件静态注册 |
| `@adf/cli` | `@adf/kernel`、`@adf/experiment`、`@adf/protocol`、`@adf/runtime` | `adf` 命令行入口、stdio 服务端/薄代理启动、本地 `127.0.0.1` HTTP 服务与零构建静态 HTML/CSS/JS Web 调试视图 |

> **约束**：首批 4 个内置插件置于 `packages/runtime/src/plugins/`，在 Runtime 启动时按 `${id}@${version}` 静态注册，且只能经 `@adf/plugin-sdk` 声明的能力接口访问 Blob/工作区/子进程，严禁绕过 SDK 直连 SQLite 或内核内部状态。

### 3.2 数据目录布局与单写者所有权（无双写者接管窗口）

每个规范化数据目录（先经 `fs.realpathSync` 消解软链接，目录权限强制为仅当前用户可访问的 `0700`）布局如下：

```text
<dataDir>/                          # 权限 0700
  driver.lock                       # 固定 inode 锁文件（永不 unlink、永不 rename 替换）
  driver.sock                       # 私有 Unix domain socket（权限 0600）
  adf.sqlite                        # node:sqlite DatabaseSync（WAL 模式；附带 -wal / -shm）
  blobs/
    sha256/<aa>/<64-hex>            # 不可变内容寻址对象存储（一级 256 桶分片，同 Git objects/<aa>/，初始化预建并同步）
  git-repos/
    <repoKey>.git/                  # Runtime 持久受管 bare Git 仓库（承载不可变 pins ref，与源库及临时工作区彻底分离）
  staging/                          # 受限本地大文件导入/导出暂存目录（权限 0700）
  workspaces/
    <safeRunSlug>/<attemptSeq>/     # 每次 Attempt 与技术重试专属干净目录（严禁直接拼接原始 runId/attemptId）
  tmp/                              # 同卷原子落盘临时目录（与 blobs/ 同文件系统，确保 rename 原子）
```

**唯一合法的单写者获取规则（禁止 `O_EXCL + 探活 + unlink` 竞态模式）**：
1. **固定 inode OS 排他锁**：唯一所有者必须持有 `<dataDir>/driver.lock` 固定 inode 上的**随持有进程退出（含 `SIGKILL`）由 OS 内核自动释放的排他文件锁**（POSIX `flock(LOCK_EX | LOCK_NB)` / `fcntl(F_SETLK)`，2B 实现须在 macOS/Linux 实测验证；锁文件描述符必须置 `FD_CLOEXEC`，严禁继承给任何业务子进程）。
2. **禁止删除锁文件**：`driver.lock` 永不 `unlink`、永不 `rename` 替换；文件内写入的 `{ pid, startedAt, driverVersion, socketPath }` **仅作诊断信息**，绝不作为所有权判据。
3. **持锁者专属权限**：**只有已成功获得 OS 排他锁的进程**可以清理残留 `driver.sock`、绑定新 `driver.sock`（`0600`）、打开唯一的 SQLite 写连接、执行 §5.6 启动恢复扫描，然后开始对外受理请求。个别 Attempt 进入 `needs_recovery` 仅隔离该 Attempt 写锁，**不得阻塞 Driver 启动或其他独立 Run 的服务**。
4. **未获锁者的唯一行为**：获取锁失败（`EWOULDBLOCK`）的竞争者严禁删锁、删 socket 或打开写连接；其仅允许在短暂退避窗口内重试连接 `driver.sock`（覆盖所有者“已持锁、尚未完成 `listen`”的合法启动窗口），连上则作为薄代理透传 JSON-RPC 2.0 帧，窗口超时仍无法连接则返回 `-32003 / driver_busy`。

---

## 4. Layer 2 插件 SDK、纯编译预览与首批 4 个内置插件

### 4.1 `RunnerPlugin` 接口契约（`@adf/plugin-sdk`）

为了确保 **同一冻结输入下“草稿预览 `envelopeDigest` === 实际下发 `envelopeDigest`”**，纯编译阶段严禁摄入非语义性的临时标识（`runId`、`attemptId`、物理目录路径、墙钟时间或动态 CLI 探测）；这类执行期事实只在 `execute()` 时经 `ExecutionCapabilities` 注入。

```ts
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

export interface ManagedProcessSpec {
  readonly executable: string;
  readonly args: readonly string[];
  /** 最多 64 KiB 的 UTF-8 文本，经监督器的独立管道写入子进程标准输入 */
  readonly stdin?: string;
  /** 必须是本次 Attempt 工作目录或其内部相对子目录（经 realpath 核验防越界） */
  readonly cwdRelative?: string;
  /** 仅允许在 Runtime 白名单基础之上附加非敏感变量；严禁覆盖隔离 HOME/TMPDIR/凭据边界 */
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly stdoutRelativePath?: string;
  readonly stderrRelativePath?: string;
  /** 受信验证器使用 ADF_CANDIDATE_RUNNER 启动候选编译与执行 */
  readonly candidateBuildRelative?: string;
}

export interface ManagedProcessResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdoutPreview: string;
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
  readonly abortSignal: AbortSignal;
  readBlobBytes(digest: string, maxBytes?: number): Promise<Uint8Array>;
  readBlobUtf8(digest: string, maxBytes?: number): Promise<string>;
  materializeBlobToWorkspace(digest: string, destRelativePath: string, options?: { readonly readOnly?: boolean }): Promise<string>;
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
  readonly id: string;
  readonly version: number;
  validateConfig(
    config: Readonly<Record<string, unknown>>,
    context: PluginConfigValidationContext,
  ): readonly PluginDiagnostic[];
  /** 同步纯函数：零 IO、零时钟、零随机数、零环境变量、零子进程、零模型调用 */
  compile(input: PluginCompileInput): CompiledEnvelope;
  /** 只消费已持久化的 start.envelope；禁止自行上报 stopped */
  execute(envelope: CompiledEnvelope, capabilities: ExecutionCapabilities): Promise<PluginExecuteResult>;
  /** 只读恢复：已确认整组停写后，从持久工作区重建业务结果，严禁重新运行命令 */
  collectResult?(
    envelope: CompiledEnvelope,
    processResult: ManagedProcessResult,
    capabilities: ExecutionCapabilities,
  ): Promise<PluginExecuteResult>;
  /** 可选：只读解释已编译信封，绝不成为第二条编译路径 */
  dryRun?(envelope: CompiledEnvelope): DryRunExplanation;
}
```

#### `ActionIntent` → Plugin / Runtime 映射铁律
- `compile` 意图：Runtime 先解析节点引用的全部 `AssetRef` 及评测清单并校验 SHA-256 摘要，仅拾取策略提供器的 `logicalWorkspaceSpec`、`permissionPolicy`、`frozenToolchainFacts` 三个字段（深拷贝，禁止覆盖其他编译输入），构造深冻结的 `PluginCompileInput`，同步调用 `plugin.compile(input)`；校验 `validCompiledEnvelope(envelope)`、`envelope.plugin` 匹配、`envelope.envelopeDigest === computeEnvelopeDigest(envelope)` 与 `inputs` 绑定摘要匹配、且信封的 `promptRef`、`skills[]`、`memories[]` 全部逐项通过 CAS 可读性与 SHA-256 校验后，提交 `AttemptReported(compiled)`；任何异常或校验失败提交 `AttemptReported(compile_failed)`。
- `start` 意图：Runtime 只将 Kernel 已持久化的 `intent.envelope` 传入 `plugin.execute(envelope, capabilities)`；**等待整组进程确认停写后**再收集最终输出并校验 `outcome ∈ node.outcomes`、输出键与 `node.outputs` 精确一致、`schemaRef` 匹配、新 Blob 已先于引用持久化，再提交 `AttemptReported(succeeded | failed)`。
- `stop` 意图：完全由 Runtime 进程组监督器接管（先落停止墓碑、中断 `abortSignal`、按 §5.5 停止整组进程并证实停写后提交 `AttemptReported(stopped)`）；插件无权宣告 `stopped`。
- `notify_gate` 意图：写入 `outbox` 并暴露给 CLI/Web/事件消费者，等待外部提交 `decide_gate`。

### 4.2 免模型信封预览、Diff 与 `preview → submit` 原子确认时序

`preview` 支持三种完备模式（全程零落盘、零 `start` 派发、零模型调用）：
1. **历史模式（`mode: 'recorded'`）**：读取目标 `runId` 重放事实中指定 `attemptId` 已提交的 `compiledContext`；若该 Attempt 尚未编译成功或已 `compile_failed`，明确返回 `{ status: 'no_recorded_envelope', attemptStatus }`，不伪造信封。
2. **显式激活预览模式（`mode: 'activation'`）**：给定 `{ runId, targetActivationId }`（支持普通 Run 的首个 `awaiting_submit` `exec` 节点，无需已有检查点）：
   - Runtime 在当前投影副本上于内存中模拟 `FlowRequested(submit)`，捕获生成的 `compile` 意图与真实冻结 `bindings`；
   - 解析并校验资产后调用同一纯 `plugin.compile(input)`，返回完整 `CompiledEnvelope` 与 `envelopeDigest`（若 `targetActivationId` 不是 `exec` 节点，返回明确结构说明而非伪造信封）。
3. **检查点草稿模式（`mode: 'draft'`）**：给定 `{ sourceRunId, checkpointId, draftBundle, simulateSubmit?: boolean, targetNodeId?: string, targetGraphPath?: readonly GraphPathStep[] }`：
   - Runtime 先校验 `draftBundle` 与全部插件的 `validateConfig`；
   - 可选 `targetGraphPath` 为 `{ nodeId: string, slot: 'call' | 'loop_body' }[]`；当省略时按既有规则匹配首个符合 `targetNodeId` 的意图/激活/静态节点，传入时精确限定至目标调用帧路径以区分不同嵌套子图内的同名节点；
   - 使用与源 Run 及全部 `ancestorRunIds` 互异的临时预览 ID（如 `__preview__:<random>`）与确定性 `meta.now`，在内存中调用纯函数 `initFork({ newRunId, sourceEvents, checkpointId, draftBundle, runMode: 'debug' }, { now })`；
   - 若到达 `awaiting_submit` 且 `simulateSubmit !== false`，在内存中模拟 `FlowRequested(submit)`；
   - 捕获生成的 `compile` 意图，调用同一 `plugin.compile()` 得到确定性 `CompiledEnvelope`；
   - 若用户要求预览尚未到达的下游节点（部分输入尚未产生），返回静态可确定的部分预览及 `pendingBindings: string[]`（标注“待绑定”；按当前帧冻结入口及已完成激活产物计算有效绑定，只有未绑定或可能被当前路径可达且尚未执行的上游节点沿可到达目标的具体 outcome 边产出/覆盖（Gate、Call、Loop 按相应出口映射）的消费者端口计入该列表），**不输出虚假的 `envelopeDigest`**。
4. **字段级 Diff（`EnvelopeDiff`）**：按固定字段序对比 `plugin`（`id`/`version`）、`instructions`、`promptRef`、按序 `skills[]`、按序 `memories[]`、`inputs`（逐端口指针与 `bindingDigest`）、`workspaceSpec`、`toolPermissions`、`payload`、`lateBoundNotes` 与 `envelopeDigest`。
5. **`submit(expectedEnvelopeDigest)` 的原子防漂移确认时序（无新增 Kernel 信号）**：
   - 仅当目标激活为 `exec` 且处于 `awaiting_submit` 时允许携带 `expectedEnvelopeDigest`（对非 `exec` 节点携带该字段返回 `-32602 invalid_params`）；
   - **事务外预编译**：Runtime 在事务外读取当前事实副本、解析并校验资产与冻结工具链元信息、在内存中模拟 `submit` 获取 `compile` 意图并执行纯 `plugin.compile()` 得到 `compiledEnvelope`；
   - **事务内复核与原子两步提交**：进入 `BEGIN IMMEDIATE` 写事务后，先查 `receipts`，再核对 `runs.head_event_seq` 未变、目标激活仍为 `awaiting_submit` 且冻结绑定与资产摘要一致；
     - 若 `compiledEnvelope.envelopeDigest !== expectedEnvelopeDigest` → 直接回滚并返回 `-32012 / stale_conflict`（目标激活保持 `awaiting_submit`，零事件、零 `start`）；
     - 若严格匹配 → 在**同一事务**内按序执行纯函数 `advance(facts, submitSignal)` 产生 `AttemptCreated(pending_compile)` 与 `compile` 意图，紧接着对最新事实执行 `advance(factsAfterSubmit, AttemptReported(compiled, compiledEnvelope))`，**原子持久化两批连续事件**、标记该 `compile` outbox 意图为 `completed`、只对外持久化最终有效意图（`start` 或 `waiting_write_lock`）与对应 `executions` 预登记行，并记录回执。

切片 2A 的内存提交边界：所有变更路径先原子发布事件批次对应的完整 Run 快照，再处理意图；每次后续事件批次提交也立即发布。嵌入式只读查询可在等待执行期间读取已提交快照，`inspect`、`events`、全部 `preview` 模式及变更回执的 DTO 必须与内部事实及回执缓存深拷贝隔离。

> **摘要一致承诺范围**：对冻结输入齐全、资产与策略未变的同一具体 `exec` 节点，无论经由 `preview(mode:'activation')` 还是不同 `newRunId` 的 `preview(mode:'draft')`，其预览 `envelopeDigest` 必须与实际下发到 `start.envelope.envelopeDigest` 的值**逐字节相等**。

### 4.3 首批 4 个内置插件详细规范

#### (1) `builtin:router@1`（进程内零子进程纯路由）
- **端口铁律**：`node.outputs` 必须为 `{}`；成功始终返回 `{ status: 'succeeded', outcome, outputs: {} }`。图内后续节点或图出口仍可直接引用该路由节点之前已产生的上游原件（见 `packages/kernel/src/reducer.ts:292`）。
- **配置与数据传递**：
  ```ts
  interface RouterRule {
    readonly outcome: string;
    readonly op: 'eq' | 'neq' | 'in' | 'gt' | 'gte' | 'lt' | 'lte';
    readonly value: string | number | boolean | readonly (string | number | boolean)[];
  }
  interface RouterConfig {
    readonly source:
      | { readonly kind: 'parameter'; readonly path: readonly string[] }
      | { readonly kind: 'json_input'; readonly port: string; readonly path: readonly string[]; readonly maxBytes?: number }
      | { readonly kind: 'eval_metric'; readonly port: string; readonly metric: string }
      | { readonly kind: 'eval_hard_gate'; readonly port: string };
    readonly rules: readonly RouterRule[];
    readonly defaultOutcome: string;
    readonly onMissing?: 'fail' | { readonly outcome: string }; // 默认 'fail'
  }
  ```
- **编译与执行分工**：
  - `validateConfig`：校验所有 `rules[*].outcome`、`defaultOutcome`、`onMissing.outcome` 均属于 `node.outcomes`；校验 `json_input`/`eval_metric`/`eval_hard_gate` 所指 `port` 已在 `node.inputs` 中声明且端口 `kind` 匹配（`json` 或 `eval-report`）；校验 `op` 与 `value` 类型组合合法（`in` 必为标量数组，`gt/gte/lt/lte` 必为有限实数）；`maxBytes` 默认 `1 MiB`、上限 `4 MiB`。
  - `compile`：因为 `execute` 只接收 `envelope` 与 `capabilities`、不直接接收 `PluginCompileInput.parameters`，当 `source.kind === 'parameter'` 时，`compile()` 按自有属性路径从冻结 `input.parameters` 提取该标量值并连同 `source`、`rules`、`defaultOutcome`、`onMissing` 一并固化进 `envelope.payload`。
  - `execute`：按 `source.kind` 读取值（`parameter` 读 `envelope.payload` 冻结值；`json_input` 查 `envelope.inputs` 对应 `consumerPort` 并校验 `kind === 'json'` 后按 `maxBytes` 读取已验摘要的 Blob 再逐段读取自有属性；`eval_metric` / `eval_hard_gate` 查 `envelope.inputs` 中已验 `ref.evalReport`）；按 `rules` 声明顺序首个命中生效；缺字段、非有限实数（`NaN`/`Infinity`）或类型不匹配按 `onMissing` 策略处理（默认返回确定性 `failed`）；全部规则未命中走 `defaultOutcome`。严禁表达式求值、动态代码或子进程。

#### (2) `shell-exec@1`（确定性候选/工具执行器）
- **配置 Schema**：
  ```ts
  interface ShellExecConfig {
    /** 受信可执行程序（绝对路径或 Runtime 受信工具白名单别名），严格 shell: false */
    readonly executable: string;
    /** 显式参数数组，支持有限声明式占位符（{{workspaceDir}}、{{input.<port>}}、{{output.<port>}}），禁止 shell 拼串 */
    readonly args: readonly string[];
    readonly timeoutMs?: number;
    readonly inputFiles?: Readonly<Record<string, string>>; // consumerPort -> workspace 内安全相对路径
    /** 键集合必须与 node.outputs 精确相等 */
    readonly outputSpecs: Readonly<Record<string, {
      readonly kind: 'text' | 'json' | 'file' | 'git-ref';
      readonly repoId?: string; // git-ref 时必填，输出必须为独立、已提交且干净的 checkout
      readonly relativePath: string;
      readonly schemaRef?: string;
    }>>;
    readonly successOutcome: string;
    /** 可选：非零退出码映射为业务 outcome；映射后仍必须满足全部声明的 node.outputs，缺件一律返回 failed */
    readonly nonZeroExitOutcome?: string;
    readonly envAllowlist?: readonly string[];
  }
  ```
- **执行与输出构造**：每次 Attempt（含技术重试）使用独立新建空工作目录；先将绑定输入按 `inputFiles` 校验摘要并物化进该目录（禁止符号链接越界）；通过 `capabilities.runManagedProcess` 以 `shell: false` 运行；待进程组停写后，按 `outputSpecs` 将全部输出先写入 Blob CAS，再通过 `capabilities.allocateArtifactPointer(port, digest)` 生成完整 `ArtifactPointer`（`version: 1`），补全 `kind`、声明的 `schemaRef`、`producerAttemptId = attempt.id` 与 `parents`（全部消费输入指针）。

#### (3) `shell-evaluator@1`（隔离重建、独立清单校验与 `EvaluationReport` 组装器）
- **隔离重建与防篡改铁律**：
  1. 每次评测 Attempt（含技术重试）强制使用**全新空构建目录**，从冻结的候选原件物化重建，绝不复用上一轮构建目录或旧可执行文件；
  2. **独立评测清单核验**：`compile` 与 `execute` 绝不盲信用户手填的 `config.evalSpecDigest` 字符串；Runtime 从不可变 CAS 解析冻结评测清单（`VerifiedEvalManifest`：包含受信验证器脚本/程序摘要、工具链版本与编译参数、冻结测试集与参考输出摘要、目标指标名、优化方向、聚合规则），计算其规范 SHA-256 并断言与 `config.evalSpecDigest` 精确相等，不符直接报错；
  3. **测量交接保护**：验证器脚本、测试集与最终结果 JSON 路径置于 Runtime 控制的独立只读/交接路径，候选被测代码在独立构建子目录编译与运行，无权改写验证器或最终测量结果文件。受信验证器的进程调用契约：Runtime 注入 `ADF_CANDIDATE_RUNNER`，验证器必须通过该程序执行候选编译器及候选可执行文件（以命令与参数数组调用）；该程序在 macOS 使用 Seatbelt、Linux 使用 Bubblewrap 私有 mount/PID/user/IPC/network namespace + Landlock ABI ≥ 3 双层限制候选构建子目录读写和宿主网络访问，隔离不可用、目标缺失或不可执行统一返回 125（基础设施失败，不得当作候选编译失败）；验证器将 125/126/127/71 视为基础设施失败。候选仅继承固定安全 PATH、专属 HOME/TMPDIR/XDG_CONFIG_HOME 与 LANG/LC_ALL，不继承验证器的显式 Debug 凭据。
- **配置 Schema**：
  ```ts
  interface ShellEvaluatorConfig {
    readonly candidatePort: string;
    readonly reportOutputPort: string; // node.outputs 中必须仅声明此 eval-report 端口（或额外显式诊断端口）
    readonly evalSpecDigest: string;   // 必须匹配 Runtime 独立核验的 VerifiedEvalManifest 摘要
    readonly timeoutMs?: number;
    readonly inputFiles?: Readonly<Record<string, string>>;
    readonly passOutcome: string;
    readonly failOutcome: string;
  }
  ```
- **受信验证器输出最小协议（仅输出测量事实，严禁自造归因）**：
  ```ts
  interface RawEvaluatorResult {
    readonly hardGatePassed: boolean;
    readonly metrics: Readonly<Record<string, number>>; // 必须全部为有限实数
    readonly failureCategory?: 'candidate_compile_error' | 'correctness_failed' | 'timeout' | 'other';
    readonly summary?: string;
    readonly diagnosticsRelativePath?: string;
  }
  ```
- **Runtime 强制组装 `ArtifactRef(kind: 'eval-report')`**：
  1. 精确复制绑定候选三元指针 `candidatePointer = { id: candidateRef.id, version: candidateRef.version, digest: candidateRef.digest }`；
  2. 推导 `generatorEnvelopeDigest`：
     - `candidateRef.producerAttemptId !== null` 时，查 `capabilities.lookupAttemptAttribution(candidateRef.producerAttemptId)` 读取真实 `envelopeDigest`（覆盖当前 Run 与 Fork 继承归因）；缺失判基础设施失败；
     - `candidateRef.producerAttemptId === null`（外部基线）时，必须带 `meta.baselineProvenance = { source: <非空字符串>, verified: true }` 与非空字符串 `meta.generatorEnvelopeDigest`；结构校验失败即归因缺失，受控对照仍须独立核实来源；
  3. 强制写入 `evaluator = { id: envelope.plugin.id, version: envelope.plugin.version, envelopeDigest: envelope.envelopeDigest }` 与经独立核验的 `evalSpecDigest`；
  4. 若存在诊断文件，先写入 Blob CAS 得到 `digest`，再用 `capabilities.allocateArtifactPointer('diagnostics', digest)` 生成完整 `diagnosticsRef: ArtifactPointer`（绝不直接塞 `{ digest, byteLength }`）；
  5. 将完整 `EvaluationReportPayload` 以 `canonicalJson` 编码写入 Blob CAS 得到 `reportDigest`，用 `capabilities.allocateArtifactPointer(config.reportOutputPort, reportDigest)` 分配 `{ id, version: 1, digest: reportDigest }`，补齐声明的 `schemaRef`、`kind: 'eval-report'`、`producerAttemptId: attempt.id`、`parents: [candidatePointer]`、`evalReport: payload`，确保落盘 Blob 字节、内联 `evalReport` 与返回端口键与 `node.outputs` 精确一致。
- **失败分类硬边界**：
  - 候选编译失败、数值等价失败、或被验证器捕获的候选单次超时（验证器正常退出并写出合法 `RawEvaluatorResult`）→ 返回 **`status: 'succeeded'`** + `hardGatePassed: false` 的负报告（安全保住上一轮 `Incumbent`）；
  - 验证器本身缺失、崩溃、被外层超时强杀导致无有效结果文件、JSON 损坏、指标含 `NaN`/`Infinity`、清单摘要失配或归因缺失 → 返回 **`status: 'failed'`**（基础设施故障，等待显式 `retry_step`）。

**跨平台隔离预检与工具链**：Runtime 独立探测 Candidate 实际后端（Seatbelt / Bubblewrap + Landlock），
在启动验证器前执行真实边界内的无副作用探针，带上超时和 stderr 诊断。
无法建立边界时，Attempt 以 `candidate_isolation_unavailable` 基础设施错误失败，
不得生成候选编译错误的评估报告。保留现有 verifier / testSet / expected 摘要复核。
冻结清单应填入解释器绝对路径、工具链版本及参数；兼容旧清单未指定解释器的情形，
首次编译时由 owner `ADF_PYTHON` 或绝对 PATH 查找并将解释器路径冻结进信封；
缺少冻结解释器的旧信封拒绝执行而非动态切换解释器。运行平台不支持隔离时不允许回退为无隔离执行。

#### (4) `codex@1`（Stage 2 最小非交互 Agent 适配器）
- **执行形态**：仅支持单次非交互 `codex exec`（`shell: false`），由 Runtime 固定工作区、只读物化输入文件、输出候选收集路径、模型/审批/沙箱 CLI 参数与超时。
- `config.stdinInputs` 可声明要随 Prompt 通过标准输入传给 Codex 的 UTF-8 输入端口。端口须已声明、唯一且未列在 `inputFiles` 中。Runtime 使用信封已绑定的 Blob 摘要读取正文，按端口标注后，通过受管进程的 `stdin` 传给 `codex exec -`。完整请求上限为 64 KiB，超限或非 UTF-8 输入拒绝执行。正文只经专用输入管道交给子进程。`inputFiles` 继续提供只读文件，未使用 `stdinInputs` 的节点沿用原命令行形式。
- **版本冻结**：`codex --version` 由 Runtime 在编译前预探测并写入 `PluginCompileInput.frozenToolchainFacts`（或仅记为执行观测），**严禁在纯 `compile()` 内执行外部子进程探测**。
- **隔离与边界**：接入同一 POSIX 进程组停写监督；在 `debug` 模式下仅使用显式注入的调试凭据，不继承宿主机生产凭据；若需执行不受信任候选代码，须满足 §5.4 隔离要求；启动前人工确认通过 `activationMode: 'explicit'` + `preview` + `submit(expectedEnvelopeDigest)` 实现；Stage 2 不实现阶段内 `steer`/`queue`/PTY。

---

## 5. Layer 3 单写者持久化、对象存储、隔离与崩溃恢复

### 5.1 SQLite 6 表 Schema（`node:sqlite` `DatabaseSync`）

连接初始化固定执行：
```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

6 张职责单一表（**轨迹、Loop、Incumbent、Gate 与检查点严格从 `events` 投影，不建第二套业务投影表**）：

```sql
-- 1. Run 目录与事件头锚点
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,                 -- running | completed | failed | cancelled
  run_mode TEXT NOT NULL,               -- production | debug
  bundle_digest TEXT NOT NULL,
  source_run_id TEXT,
  source_checkpoint_id TEXT,
  source_event_seq INTEGER,
  proposal_id TEXT,
  experiment_spec_digest TEXT,          -- 可选：受控对照实验运行前冻结的 ExperimentSpec CAS 摘要
  head_event_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. 唯一真相事件流水账
CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  id_seq_after INTEGER NOT NULL,
  payload_json TEXT NOT NULL,           -- 规范化完整 KernelEvent JSON
  PRIMARY KEY (run_id, event_seq),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

-- 3. 业务幂等回执单（scope 使用 canonicalJson 编码的结构化元组；外部/结果/停机作用域互不混用）
CREATE TABLE IF NOT EXISTS receipts (
  scope TEXT NOT NULL,                  -- 如 ["rpc","run"] | ["rpc","fork",srcRunId,ckptId] | ["rpc","run_cmd",runId,method] | ["internal","attempt_report",runId,attemptId]
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  request_digest TEXT NOT NULL,         -- 规范化业务请求载荷 SHA-256（不含 JSON-RPC id）
  outcome_kind TEXT NOT NULL,           -- result | business_error（瞬时存储/锁故障绝不缓存）
  response_json TEXT NOT NULL,          -- 仅存业务 result 或 error.data，重试时以本次 JSON-RPC id 包装返回
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, idempotency_key)
);

-- 4. Kernel 意图派发队列（compile / start / stop / notify_gate）
CREATE TABLE IF NOT EXISTS outbox (
  run_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- compile | start | stop | notify_gate
  attempt_id TEXT,
  gate_instance_id TEXT,
  payload_json TEXT NOT NULL,           -- 完整 ActionIntent JSON
  state TEXT NOT NULL,                  -- pending | dispatched | completed | superseded
  created_event_seq INTEGER NOT NULL,
  completed_event_seq INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, intent_id),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

-- 5. 受管执行与进程组监督现场（随 start 意图同事务建立，彻底消除 stop_fence 漏写窗口）
CREATE TABLE IF NOT EXISTS executions (
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  start_intent_id TEXT NOT NULL,
  execution_kind TEXT NOT NULL,         -- in_process | process_group
  runner_id TEXT NOT NULL,
  runner_version INTEGER NOT NULL,
  envelope_digest TEXT NOT NULL,
  workspace_path TEXT,                  -- in_process 插件可为空；process_group 为安全分配目录
  launch_token TEXT NOT NULL UNIQUE,    -- 每次放行唯一令牌
  pid INTEGER,
  pgid INTEGER,
  supervisor_pid INTEGER,               -- 保持到整组退出的监督器 PID（不以已退出原组长作为唯一判据）
  supervisor_marker TEXT,               -- 监督器启动身份指纹 + 哨兵锁文件路径
  phase TEXT NOT NULL,                  -- queued | preparing | launched | result_staged | stopping | succeeded | failed | stopped | needs_recovery
  stop_fence INTEGER NOT NULL DEFAULT 0,-- 单调 0 -> 1：一旦置 1 永不清零，立即封死未放行启动与迟到结果
  stop_reason TEXT,
  staged_result_json TEXT,
  external_effect_state TEXT NOT NULL DEFAULT 'none', -- none | unknown | confirmed
  recovery_note TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt_id),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

-- 6. 不可变资产与快照防删钉子表（首版保留不 GC）
CREATE TABLE IF NOT EXISTS pins (
  pin_id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_kind TEXT NOT NULL,             -- run | checkpoint | incumbent | eval_report | asset | git_ref | experiment
  owner_id TEXT NOT NULL,
  object_kind TEXT NOT NULL,            -- blob | git_ref
  object_ref TEXT NOT NULL,             -- blob 为 64 位 sha256；git_ref 为 <repoKey>:<refName>:<commitOid>
  created_at TEXT NOT NULL,
  UNIQUE (owner_kind, owner_id, object_kind, object_ref)
);

CREATE INDEX IF NOT EXISTS idx_outbox_state ON outbox(state, run_id);
CREATE INDEX IF NOT EXISTS idx_executions_phase ON executions(phase);
CREATE INDEX IF NOT EXISTS idx_pins_object ON pins(object_kind, object_ref);
```

### 5.2 短事务原子提交与防竞态规则
1. **重放与资产准备在事务外，写事务短提交**：全量历史事件重放与资产/Blob 读取在事务外完成；进入 `BEGIN IMMEDIATE` 写事务后，先核验 `receipts` 与 `runs.head_event_seq` 乐观锁（若 `head_event_seq` 发生变化则重试或回滚并丢弃内存预演结果）。
2. **创建 Run / Fork 的外键与重名顺序**：先查 `receipts`；若未命中回执但 `runs` 中已存在同 `run_id`，明确返回 `-32013 / run_id_conflict`；新建时先插 `runs` 父行，再插首批 `events`、`outbox`、`executions`、`pins`、`receipts`。
3. **消除 `stop_fence` 漏写窗口**：
   - 凡事务提交了 `start` 意图，**必须在同一事务内立即插入对应的 `executions` 预登记行**（`phase = 'queued'`、`stop_fence = 0`）；
   - 凡事务提交了 `stop` 意图，**必须在同一事务内**将目标 `executions` 的 `stop_fence` 单调置为 `1`、`phase = 'stopping'`（断言更新行数 `changes === 1`），并把同一 Attempt 尚未领取的 `start` 意图标记 `superseded`；`stop_fence` 永不清零；
   - 派发器领取 `start` 时必须使用条件更新（`outbox.state = 'pending'` 且 `executions.stop_fence = 0` 且 Kernel Attempt 为 `running`），将 `executions.phase` 从 `queued` 推进到 `preparing`。
4. **结果结账与终态闭合**：`AttemptReported(succeeded | failed | stopped)` 被 Kernel 受理时，在同一事务内原子写入结果事件、更新 `runs.head_event_seq`、标记旧 `outbox` 为 `completed`、写入新 `outbox`（及伴随 `executions`）、将本 Attempt 的 `executions.phase` 更新为最终态（`succeeded | failed | stopped`），并写入内部回执。
5. **严禁进入 SQLite 事务的操作**：Blob 磁盘写入与 `fsync`、Git 克隆/写入 ref、子进程 spawn/wait、模型网络调用。

### 5.3 Blob CAS、受管 Git 仓库与安全路径编码
1. **安全路径与 Git Ref 编码（修复含冒号 `attemptId` 与任意 `runId` 缺陷）**：
   - 严禁把原始 `runId`、`attemptId`（形如 `<runId>:attempt:<n>`）或 `port` 直接拼进文件系统路径或 Git ref 名称；
   - 工作区目录采用安全路径段：`<dataDir>/workspaces/<sha256(runId).slice(0, 16)>/<attemptSeq>/`，原始业务 ID 留在数据库；
   - Git 保留 ref 使用规范元组的确定性摘要：`refs/adf/pins/<sha256(canonicalJson([runId, attemptId ?? 'entry', port]))>`（天然通过 `git check-ref-format`，永不冲突）。
2. **持久受管 Git 仓库（防止清理工作区时误删保留 ref）**：
   - Runtime 启动选项 `DriverOptions.repositories?: Readonly<Record<string, string>>` 显式配置可信 `repoId → localSourceRepoPath` 映射；CLI 通过可重复的 `--repo <repoId>=<path>` 传入；Run 的冻结基线通过独立的 `--repositories <JSON 或 @file>` 传入，RPC 仅可引用已配置标识，绝不将调用方的 `repoId` 解释成任意宿主路径。Runtime 在 `<dataDir>/git-repos/<repoKey>.git` 维护持久 bare 仓库（与源库和临时工作区彻底分离，既不修改源库 refs，也不会因删除 Debug 工作区副本而丢失提交）；
   - 凡产生或导入 `ArtifactRef(kind: 'git-ref')`（含入口基线），先将 `headCommit` 对象导入受管 bare 仓库并创建不可覆盖私有 ref，校验提交对象可读后，再在 SQLite 事务提交 `pins`（`object_ref = <repoKey>:<refName>:<commitOid>`）与事件；Fork 直接复用已有 pin。
3. **Blob CAS 落盘与可读性承诺范围**：
   - 按原始字节 SHA-256（64 位小写十六进制）存于 `<dataDir>/blobs/sha256/<d[0..2]>/<d>`（一级 256 桶分片，初始化预建并同步，成功后原子写入并同步 `.fanout-synced` 哨兵；无哨兵时补齐并重新同步 `dataDir`、`blobs`、`blobs/sha256`、`staging`、`tmp` 完整目录链，正常重开不额外刷盘）；
   - 写路径：对同一已打开文件流式算 SHA-256 写入 `<dataDir>/tmp/<uuid>.part` → `fsync` 文件 → 必要时创建分片目录并 `fsync` 新建目录链 → 原子 `rename`（若目标已存在先核验字节长度与 SHA-256 匹配）→ `fsync` 目标分片目录 → 再提交 DB 引用与 `pins`；rename 前标记分片目录为 dirty，目录同步成功才清除；rename 后分片同步失败时额外持久化 `tmp/dirty-<bucket>` 标记并同步 tmp，正常路径无额外标记 IO；同实例重试或重启时必须先补同步成功再清除标记。缓存命中校验使用固定 64 KiB 分块 SHA-256，不整块加载对象；
   - **可读性范围**：所有声明由 CAS 承载的对象引用（`text`/`json`/`file`/`eval-report` 工件、诊断、资产、评测/实验清单、入口基线与外部 `feedbackRef`）在提交引用前必须已在 CAS 可读且摘要匹配；纯语义摘要（`bundleDigest`、`bindingDigest`、`envelopeDigest`）与 Git commit 各自归属事件/受管 Git 仓库，不要求额外存成独立 Blob。

### 5.4 工作区与 Debug 模式强隔离
1. **每轮与每次重试干净目录**：每次外部 `Attempt` 分配独立空工作目录，防止旧轮产物残留。
2. **`baseline.runMode === 'debug'` 最小权限隔离**：
   - 源仓库只读保护；凡需写 Git 元数据时创建**独立仓库副本**（独立 `.git`，严禁使用共享源库 refs/config 的 linked worktree）；
   - 为子进程分配本次 Attempt 专属空 `HOME`、`XDG_CONFIG_HOME`、`TMPDIR`；环境变量走严格白名单（剥离云凭据、生产 API Key、`SSH_AUTH_SOCK`、生产 Agent socket 与隐式全局配置）；
   - 需要真实模型调用的调试插件（如 `codex@1`）仅经显式调试凭据通道授权，绝不静默继承宿主机生产凭据；Runtime 宿主可显式配置 `DriverOptions.debugCredentials`，仅向已授权 Debug Agent adapter 传入该 adapter 的调试凭据，不接受 RPC 载荷覆盖；Stage 3 起兼容的旧平铺配置仅属于 Codex，shell 执行器和评测器不注入 Agent 凭据；
   - 对会执行不受信任任意代码的插件，在同一 OS 用户下仅清理环境变量与独立目录不足以阻断其读取宿主机用户文件；若未配置实际 OS 级文件系统隔离边界，Runtime 在 `debug` 模式下必须返回 `-32040 / debug_isolation_refused` 拒绝执行。

### 5.5 POSIX 受监督进程组、全路径停写证明与防逃逸协议

> **核心不变量**：Kernel 在 **`succeeded`、`failed`、`stopped` 三个状态都会释放 `writeScope`**（见 `packages/kernel/src/reducer.ts:258`）。因此，**正常成功路径同样必须先证实整个受管进程组已完全停止写入，再收集输出并提交 `succeeded`**，杜绝“主进程以 0 退出但孙进程仍在改写产物”引发的并发写污染。

#### 单监督器 + 两阶段放行启动协议
1. **每 Attempt 单监督器约束**：每个外部执行 `Attempt` 对应唯一一个由 Runtime 启动的轻量子进程监督器（`detached: true` 建立独立进程组 `pgid = supervisor.pid`），`capabilities.runManagedProcess` 在该单一监督器进程组内顺序运行命令（且单命令超时同样触发整组停机），保证 `executions` 行与进程组 1:1 映射。
2. **等待放行阶段（防早执行）**：
   - 监督器启动后先独占持有 `<workspace>/.adf-supervisor.lock`（OS 排他锁，存活期间持有、进程退出自动释放），随后阻塞读控制管道等待 1 字节 `GO` 信号；
   - 若控制管道收到 EOF、非法字节或父端提前退出，监督器**绝不启动业务命令**，直接释放锁并退出（可 100% 证明业务从未放行）。
3. **身份持久化与串行放行**：
   - Driver 采集 `supervisor_pid`、`pgid` 与 `supervisor_marker`（启动时间指纹 + 哨兵锁文件路径），在进程内按 Attempt 串行化“检查 `stop_fence === 0` + 写入 `GO` 字节”与 `cancel`/`abort_iteration`（事务内绝不等待子进程）；
   - 事务内复查 `stop_fence === 0` 后更新 `executions.phase = 'launched'` 并 `COMMIT`，再向管道写入 `GO` 字节；若事务复查已为 `stop_fence === 1`，直接终止监督器并可证明从未放行；
   - **诚实窗口界定**：`phase = 'launched'` 提交与写入 `GO` 之间仍存在极小崩溃窗口，因此崩溃重启见到 `phase = 'launched'` 一律视为**“可能已放行”**，绝不自动重派。
4. **整组停写证明与持久结果通道（跨 Driver 重启可接管）**：
   - 监督器在同一 Attempt 内保持存活，GO 后通过控制管道顺序接收命令，每条命令均按 `pgid` 与 `ps` 的 PPID 传递闭包、已观测到的后代 PID/启动指纹核验零存活写者，再回复退出状态；收到 FINISH 才退出并释放哨兵。脱组后仍可归属的后代也必须等待。
   - 确认所有业务写者已停写并关闭输出句柄后，监督器将退出信息原子写入 `<workspace>/.adf-supervisor-result.json`（临时文件 + `fsync` + `rename`），并持久化 `.adf-supervisor-proof.json` 的 stopped 证据，随后才退出并释放 `.adf-supervisor.lock`；证据不完整（如监督器非正常退出而可能存在无法归属的脱组后代）时保守进入 needs_recovery；
   - 正常路径下，Driver 确认业务组停写、校验结果并读取最终工作区输出写入 Blob CAS 后，才更新 `staged_result_json` 并向 Kernel 提交 `AttemptReported(succeeded | failed)`。
5. **强停协议（`stop` 意图或 `timeoutMs` 到期）**：
   - `stop` 意图与事件同事务置 `stop_fence = 1`、`phase = 'stopping'`；
   - Driver 先核验监督器哨兵锁与 `supervisor_marker` 身份，向原监督器发 TERM 请求；监督器在持锁期间轮询已归属的整组及后代，对存活写者发送 TERM、宽限期（默认 5000ms）后发送 KILL，直至确认零存活写者、持久化停写证明并释放哨兵。控制管道 EOF 时执行同样的停写流程。
   - `stopped` 仅证明本地写进程组停写；已发出的远端模型请求或外部计费记为 `external_effect_state = 'unknown'`。

### 5.6 崩溃重启恢复唯一优先序决策表

Driver 持锁启动后、对外接受新变更前，扫描全部未完成 `outbox` 与活跃 `executions`，按**下列严格从上到下的唯一优先序**裁决：

| 优先级 | 持久证据与状态 | 唯一允许的恢复动作 |
|---|---|---|
| **1** | `pending_compile`，或 `in_process` 意图（如 `builtin:router`）且 `stop_fence === 0`，或可证明业务从未放行（`queued`/`preparing` 且监督器锁已释放、无结果文件） | 纯编译与进程内 `builtin:router` 可安全重算；`start` 在重核 Kernel Attempt 仍为 `running`、outbox 有效且 `stop_fence === 0` 时可重新拉起；已过期意图按重放事实标 `completed`/`superseded` |
| **2** | Kernel 为 `stopping` **或** `executions.stop_fence === 1` | **停止路径绝对优先**，丢弃一切迟到业务结果。若证实整组已停写（或从未放行）且 Kernel 为 `stopping`，上报 `AttemptReported(stopped)`（**含 `cancelled` 终态 Run**）；若核实监督器组仍存活，继续执行 §5.5 强停流程直至停写证明达成 |
| **3** | Kernel 为 `running`、`stop_fence === 0`、已证实整组停写、且存在完整可核验的 `staged_result_json` 或 `.adf-supervisor-result.json` | 校验结果与关联输出 Blob 完整后，按 `launch_token` 内部幂等作用域补交一次 `AttemptReported(succeeded \| failed)` |
| **4** | Kernel 为 `running`、`stop_fence === 0`、已证实整组停写、曾进入 `launched`（可能已放行）、但结果缺失 | 标记 `external_effect_state = 'unknown'`，上报 `AttemptReported(failed)`；**严禁自动重试**，等待显式 `retry_step` |
| **5** | 经哨兵锁与 `supervisor_marker` 核实原监督器仍存活且 Kernel 为 `running`、`stop_fence === 0` | 通过监督器哨兵锁与持久 `.adf-supervisor-result.json` 通道继续监督，待其停写落盘后转入规则 3 或 4（不依赖已丢失的原 `ChildProcess` 管道） |
| **6** | 放行窗口不明、监督器意外消失而同 `pgid` 仍有无法归属的进程（可能 PID/PGID 复用）、或无法证明整组停写 | 置 `executions.phase = 'needs_recovery'` 与 `recovery_note`，保留该 Attempt 的工作区隔离与 `writeScope` 写锁；**禁止向数值可能复用的 PGID 发信号、禁止自动重派、禁止接收迟到成功**；保持其他独立 Run 正常服务，开放 `inspect` 与显式 `recheck_recovery` 重新核验路径 |

**外部结果补交契约（2B-2）**：在确认整组停写、Kernel Attempt 仍为 `running` 且 `stop_fence === 0` 后，已有 `staged_result_json` 优先校验、幂等补交；放行前已暂存的完整 failed（无 pgid、无 supervisor marker，且可证实从未放行）同样直接补交失败；仅存在监督器退出记录时，只有实现可选 `collectResult` 的插件才能经只读工作区能力采集和校验业务产物，再先持久化 staged result 后补交。没有采集器或产物不完整时按规则 4 记录 `failed` 与 `external_effect_state = 'unknown'`，退出码 0 不单独代表业务成功。

---

## 6. 跨语言协议层（`@adf/protocol` · stdio JSON-RPC 2.0）

### 6.1 传输、双向帧长控制与安全文件交接
- **分帧与入站超限**：UTF-8 NDJSON，每行一个 JSON-RPC 2.0 对象，默认单帧上限 `4 MiB`（`4 * 1024 * 1024` 字节，可在 `initialize` 协商更小值）。收到超限入站行时按唯一确定策略处理：停止缓冲该行、返回 `-32600 / frame_too_large` 错误并清理至下一换行符（或超极端保护阈值直接关闭连接），严禁无界内存增长。
- **出站双向帧长与 CAS 溢出（消除 `RunInitialized` 卡死游标）**：
  - 派发带 ID 请求前，用原 ID 及最大安全整数长度字段预留最小 CAS 溢出响应帧空间；若无法容纳，提前返回 `-32600 / frame_too_large`（错误帧也放不下原 ID 则返回 `id: null`），不执行变更。
  - `events` 按**编码后字节预算**（而非仅条数）分页返回，确保整帧不超过协商的 `maxFrameBytes`；若未显式指定 `maxBytes` 且单条事件溢出页仍超限，则经通用 CAS 溢出返回整个成功页；显式过小预算返回 `invalid_params`；
  - 若**单条事件**（例如含大型 `bundle` 与 `forkRestored` 的 `RunInitialized`）或任意已成功的变更/查询结果响应单帧超过 `maxFrameBytes`，Driver 将其规范 JSON 写入 CAS 并返回紧凑溢出占位对象 `{ oversized: true, eventSeq?, kind?, blobDigest, byteLength }`，整个成功结果溢出时仍返回原请求 ID 的 JSON-RPC 成功响应（CAS 对象仅包含原 result，不含外层 RPC 帧）；客户端经 `blob.get` 完整取回校验后再推进游标，彻底杜绝客户端永久卡在同一 `eventSeq`。
- **流分离**：`stdout` 严禁输出任何非协议内容；日志与本地 Web 引导地址一律写 `stderr`。
- **受限本地文件交接**：
  - 文件路径型 `blob.put(sourcePath)` 与 `blob.get()` **仅向受信 stdio / Unix socket 客户端开放**（Web 禁用任意文件路径操作）；
  - 仅允许操作 Runtime 托管的 `<dataDir>/staging/` 或启动 Driver 时显式配置的只读授权根目录下普通文件，打开后基于已打开文件描述符核验真实路径（防符号链接逃逸与覆盖已有目标）；
  - `blob.get` 由服务端在 `<dataDir>/staging/` 内以 `O_CREAT | O_EXCL | O_NOFOLLOW` 创建新暂存文件、固定 64 KiB 分块流式写出并校验摘要（失败删除暂存文件）并返回 `{ digest, byteLength, stagedPath }`，由调用方自行复制到最终位置（或传 `inlineBase64: true` 时先据文件大小计算 base64 编码长度，确认对象 ≤ `1 MiB` 且完整帧预算足够后才读入内存并内联；否则直接流式导出）。

### 6.2 握手协商与分切片能力宣告（`initialize`）
每个连接必须先完成 `initialize`：
```json
// Request
{
  "protocolVersion": "adf.rpc/v1",
  "irVersions": ["wf.ir/v1"],
  "clientInfo": { "name": "py-compiler-host", "version": "0.1.0", "language": "python" },
  "maxFrameBytes": 4194304
}
// Response
{
  "protocolVersion": "adf.rpc/v1",
  "irVersion": "wf.ir/v1",
  "driverVersion": "0.1.0",
  "dataDir": "/abs/path/to/data",
  "maxFrameBytes": 4194304,
  "capabilities": {
    "blobStaging": true,
    "preview": true,
    "durableExecution": false,
    "controlledCompare": false,
    "productionFork": false
  }
}
```
> **分切片能力位约束**：各切片只宣告实际已实现的能力（**2A**：`blobStaging: true, preview: true, durableExecution: false, controlledCompare: false`；**2B**：`durableExecution: true`；**2C**：`controlledCompare: true`；整个 Stage 2 `productionFork: false`）。未握手调用业务方法返 `-32001 not_initialized`，版本无交集返 `-32002 incompatible_version`。

宿主启用 trusted-only 部署时，initialize 响应额外包含顶层字段
`"deployment": "trusted-only"`；标准部署省略该字段以保持兼容。它是实际 owner 的只读
部署信息，不是请求参数、隔离证据或 RunMode。Web 通过 `X-ADF-Deployment` 显示实际 owner 策略。

### 6.3 完整方法清单

| 方法 | 类型 | 幂等与 JSON-RPC 规则 | 核心参数与返回 |
|---|---|---|---|
| `initialize` | 握手 | 连接级单次 | 协商协议、`wf.ir/v1`、帧长与能力 |
| `blob.put` | 导入 | 按内容幂等 | `{ sourcePath }`（受限授权路径）或 `{ contentBase64 }`（≤ 1 MiB）+ 可选 `expectedDigest` → `{ digest, byteLength }` |
| `blob.get` | 导出 | 受信客户端 | `{ digest, inlineBase64? }` → 校验摘要后写出到 `<dataDir>/staging/` 新文件并返回 `{ digest, byteLength, stagedPath }`（或内联 base64） |
| `run` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, bundle, runMode, parameters, repositories?, entryArtifacts, experimentSpecDigest? }` → `{ accepted, runId, headEventSeq, status, waitingReasons }` |
| `fork` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, newRunId, sourceRunId, checkpointId, draftBundle, proposalId?, experimentSpecDigest?, runMode? }` → Stage 2 对 `'production'` 统一返 `-32021` |
| `inspect` | 只读 | — | `{ runId? }`：无 `runId` 列出 `runs`；有 `runId` 返回 `{ run, experimentSpecDigest?, factsSummary, frames, openGates, trajectory, checkpoints, waitingReasons, outputs?, executionsSummary, headEventSeq }`（绑定受控实验时提供已冻结的 `experimentSpecDigest`；终态完成时 `outputs` 直接复用 `resolveGraphOutputs`；Web 隐藏敏感字段） |
| `events` | 只读补读 | — | `{ runId, afterEventSeq, limit?, maxBytes? }` → 严格返回 `eventSeq > afterEventSeq` 的有序事件（或单条超限 CAS 溢出对象）、`nextCursor`、`headEventSeq`、`hasMore` |
| `preview` | 只读预览 | — | `mode: 'recorded' | 'activation' | 'draft'`（详见 §4.2）→ `{ status, envelope?, pendingBindings?, diff?, dryRun? }`（全程零模型调用） |
| `compare` *(2C)* | 只读对照 | — | `{ experimentSpecDigest, baselineRunId, proposedRunId, evalGateSpec? }` → `{ comparable, reasons, controlEvidence, baselineSelection?, proposedSelection?, verdict?: EvalGateVerdict }` |
| `submit` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, actorId, targetActivationId, expectedEnvelopeDigest?, reason? }` |
| `retry_step` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, actorId, targetActivationId, failedAttemptId, reason? }` |
| `decide_gate` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, decisionId, gateInstanceId, bindingDigest, actorId, outcome, reason?, feedbackRef? }`（同 `decisionId` 同载荷按 Kernel 语义幂等接受，对已关闭 Gate 发新决策返 `stale_conflict`） |
| `abort_iteration` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, actorId, expectedIterationFrameId, feedbackRef?, reason? }` |
| `cancel` | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, actorId, reason? }` |
| `recheck_recovery` *(2B)* | 变更 | 必带 `id` 与 `idempotencyKey` | `{ idempotencyKey, runId, attemptId, actorId }` → 对处于 `needs_recovery` 的 Attempt 重新执行停写/进程组核验，取得新停写证据后方释放写锁 |

> **JSON-RPC 严格约定**：所有带副作用方法必须携带 JSON-RPC `id`（拒绝无 `id` 的 Notification，返回 `-32600`）；保留标准 JSON-RPC 错误（`-32700` 解析错、`-32600` 无效请求、`-32601` 未知方法、`-32602` 无效参数）；Kernel 原始拒绝码（如 `stale_gate`、`binding_digest_mismatch`、`stale_activation`、`stale_iteration`）原样保留在 `error.data.kernelCode` 中。

### 6.4 自定义业务错误码表

| JSON-RPC `code` | `data.code` | 含义 |
|---|---|---|
| `-32001` | `not_initialized` | 未完成 `initialize` 握手即调用业务方法 |
| `-32002` | `incompatible_version` | 协议版本或 `wf.ir/v1` 无交集 |
| `-32003` | `driver_busy` | 无法取得数据目录锁且连接现有所有者超时 |
| `-32004` | `capability_not_supported` | 当前切片/配置未启用所调用的高阶能力（如 2A/2B 调 `compare`） |
| `-32010` | `idempotency_conflict` | 同一作用域与幂等键携带了不同业务载荷 |
| `-32011` | `run_not_found` | 指定 `runId` 不存在 |
| `-32012` | `stale_conflict` | 陈旧状态冲突（`data.kernelCode` 保留 `stale_gate` / `binding_digest_mismatch` / `stale_activation` / `stale_iteration` / `envelope_digest_mismatch`） |
| `-32013` | `run_id_conflict` | 不同业务请求占用了已存在的 `runId` / `newRunId` |
| `-32020` | `fork_rejected` | 内核拒绝 Fork（`data.diagnostics` 透传精确诊断码） |
| `-32021` | `production_fork_not_supported` | Stage 2 运行时统一拒绝合法枚举 `runMode: 'production'` Fork |
| `-32022` | `validation_failed` | Bundle、插件 `validateConfig` 或入口产物可读性校验失败 |
| `-32030` | `blob_not_found` | 指定 SHA-256 Blob 不存在 |
| `-32031` | `blob_digest_mismatch` | 文件/对象字节摘要与声明不符 |
| `-32032` | `path_access_denied` | 路径越出授权根、命中符号链接越界或试图覆盖已有目标 |
| `-32040` | `debug_isolation_refused` | Debug 模式下拒绝无 OS 隔离边界的不受信任任意命令执行 |

---

## 7. 轻量本地 Web 调试视图（`127.0.0.1` · 2C 交付）

### 7.1 服务形态与单一无歧义安全模型
- 使用 Node 内置 `node:http` 提供零构建静态 HTML/CSS/JS 与 `/api/*` 端点，**强制仅绑定 `127.0.0.1`**（严禁默认绑定 `0.0.0.0`）。
- **单一认证与防跨站路径（全覆盖读写 `/api/*`）**：
  1. 启动时生成加密随机 `sessionToken`，向 `stderr` 打印带 fragment 的本地入口 URL `http://127.0.0.1:<port>/#token=<sessionToken>`（严禁打印到协议 `stdout`）；
  2. 静态页加载脚本读取 `location.hash` 中的 `token` 存入 `sessionStorage`，并立即执行 `history.replaceState(null, '', location.pathname)` 从地址栏清除 fragment；
  3. **全部 `/api/*` 请求（含读源码/信封/诊断/下载 Blob 与所有写命令）**必须校验：`Host` 仅允许 `127.0.0.1:<port>` 或 `localhost:<port>`，且携带合法 `X-ADF-Session-Token`；
  4. **全部变更请求（`POST /api/rpc` 中的变更方法）**额外严格校验 `Origin === http://127.0.0.1:<port>`（或 `http://localhost:<port>`）；任意不符一律返回 `403 Forbidden`；
  5. Web 禁用文件路径型 `blob.put/get`，读取授权工件仅走受认证的只读下载端点 `/api/blobs/<digest>`（强制 `X-Content-Type-Options: nosniff`；页面内所有插件输出、Diff 与诊断均按纯文本渲染，禁止 `innerHTML` 注入）；`executions` 向 Web 投影时隐去 `launch_token` 与敏感宿主机路径。
- **双轨增量刷新**：页面按游标轮询 `events(runId, afterEventSeq)` 获取实时事件，同时按固定低频间隔刷新 `inspect`（确保不产生新 Kernel 事件的 `executions` 状态变化如 `needs_recovery` 也能及时展示）。

### 7.2 四个核心交互面与受控 `EvalGate` 核验规则
1. **轨迹与 Loop / Incumbent 下钻**：组合 `inspect`（含 Frame 栈、开放 Gate、`executionsSummary`）与 `projectTrajectory`（Loop 轮次、候选、报告与 Incumbent 演化），清晰区分“候选硬验证失败”、“基础设施失败（可 `retry_step`）”、“人工打断”与“进程待恢复（展示最近核验证据及 `recheck_recovery` 入口）”。
2. **信封预览与逐字段 Diff**：调用 `preview`（支持 `recorded`、`activation`、`draft`），并排展示完整 `CompiledEnvelope` 与逐字段 Diff（含 `plugin.id/version`），标注“待绑定”未来输入，全程零模型调用。
3. **静止检查点 Fork 与受控 `EvalGate` 对照（`compare`）**：
   - **运行前冻结实验契约（`ExperimentSpec`，防事后挑轮与改阈值）**：发起受控对照前，将完整 `ExperimentSpec` 固化进 CAS 并由两条对比 Debug Fork 在创建时经 `experimentSpecDigest` 绑定：
     ```ts
     interface ControlledExperimentSpec {
       readonly experimentId: string;
       readonly proposalRef?: { readonly proposalId: string; readonly blobDigest: string }; // Stage 3: CAS 完整提案
       readonly sourceRunId: string;
       readonly sourceCheckpointId: string;
       readonly sourceEventSeq: number;
       readonly sourceBundleDigest: string;
       readonly targetLoopPath: readonly GraphPathStep[]; // 精确定位嵌套 Loop 所在的图路径
       readonly targetLoopNodeId: string;                 // 命中多实例时报错而非猜选
       readonly evalSpecManifestDigest: string;           // 独立冻结的验证器/工具链/用例/指标清单摘要
       readonly evalGateSpec: EvalGateSpec;               // 含 direction、minImprovement、evalSpecDigest 等全部规则
       readonly generatorPermissionPolicyDigest?: string; // 可选的生成器独立权限摘要
       readonly permissionPolicyDigest: string;           // 排除临时物理目录后的稳定权限与工具链策略摘要
       readonly reportSelectionPolicy: 'final_incumbent_fresh_only' | 'final_incumbent_allow_inherited';
     }
     ```
   - **`compare` 8 项机械核验**：
     1. 两条 Run 的 `runId` 互异，且均满足 `baseline.runMode === 'debug'`；
     2. 两条 Run 均绑定同一已验证 `experimentSpecDigest`（若请求额外传入 `evalGateSpec`，必须与冻结清单逐字段相等）；
     3. 两条 Run 的 `forkOrigin` 完全匹配冻结的 `sourceRunId`、`sourceCheckpointId`、`sourceEventSeq`、`sourceBundleDigest`；
     4. 两条 Run 冻结基线（`parameters`、`entryArtifacts`、`repositories`）完全一致；
     5. 按 `targetLoopPath + targetLoopNodeId` 唯一定位两侧对应 Loop 实例（命中多个返回歧义错误），核对**比较起点（检查点时刻）**的已耗轮次、`maxIterations` 与剩余预算完全相等（终局实际消耗分别展示，支持合法早停）；Stage 3 支持 Loop 前检查点，此时两侧首个 LoopOpened 必须为零消耗且无继承 Incumbent，初始预算一致；
     6. 两侧实际执行的评测清单与生效权限策略摘要（排除临时物理目录）均等于冻结的 `evalSpecManifestDigest` 与 `permissionPolicyDigest`（生成器使用可选的 `generatorPermissionPolicyDigest`，缺省沿用基础摘要；Codex 与 AGY 扩展权限不适用于同轨迹的辅助 Shell/内置路由器；Codex 信封的权限摘要包含生效的 sandbox，缺省为 workspace-write）是否一致；
     7. 按 `reportSelectionPolicy` 确定性选出双方报告（禁止事后任挑一轮），并核验每份报告对应的 Loop 实例、候选指针、生产者归因及事件记录：若最终胜者继承自检查点前，沿 `recordedSourceRunId + recordedEventSeq` 溯源并显式标注 `inherited: true`（在 `final_incumbent_fresh_only` 策略下返 `comparable: false`）；
     8. 两份报告的 `evalReport.evalSpecDigest` 均等于 `evalGateSpec.evalSpecDigest`。
   - **Stage 3 提案归因补充**：若实验绑定 `proposalRef`，创建时 pin 提案 Blob；比较时按 [Stage 3 §2.4](./stage3-spec.md#24-标杆-a--标杆-b-端到端公开入口验收) 核对提案 ID、左右首事件 Bundle 摘要、评测摘要，并在控制证据记录提案 ID/摘要。
   - **规格校验**：复用 `@adf/experiment` 的 `isEvalGateSpec`，另核验 SHA-256 与 CAS 清单。创建绑定非法规格的 Run/Fork 返回 `validation_failed`；compare 读取非法已存契约时返回 `invalid_experiment_spec`。
   - **判分出口**：任一项不符 → 返回 `comparable: false` 与完整 `reasons[]`，UI 展示 **“不可作受控对照”** 且**绝不调用 `evaluateEvalGate`**；全部满足 → 将两份完整 `ArtifactRef` 传入 `@adf/experiment` 的 `evaluateEvalGate(evalGateSpec, baselineReportRef, proposedReportRef)`，完整保留实验判定器的 `accept`/`reject` 及 `reasonCode`（如 `proposed_hard_gate_failed`、`insufficient_improvement`）。
4. **人工 Gate 与控制动作**：展示 Gate 冻结输入与 `bindingDigest`；`decide_gate` 携带 `decisionId + gateInstanceId + bindingDigest`；`abort_iteration` 携带当前 `expectedIterationFrameId`；`cancel` 明确作用于整个 Run；陈旧标签页操作返回 `stale_conflict` 与具体 `kernelCode`。

---

## 8. 三切片实施路线与退出验收门禁（`2A → 2B → 2C`）

每个切片合入前必须通过仓库 4 项硬门禁：
```bash
pnpm check        # Biome format check + lint（0 error / 0 warning）
pnpm typecheck    # 严格 TypeScript 类型检查（含测试与夹具）
pnpm build        # 全 workspace 编译构建
pnpm test         # 全量 Vitest 确定性与回归测试
```
并结合独立会话审查与复测（如 `codex_verify` `test_and_review`）确认无阻断缺陷后再进入下一切片。

### 前置微步 · Stage 1 Option C 与只读导出同步
- 按 §2 完成 `InitForkInput.runMode`、`fork_mode_escalation`、`invalid_fork_run_mode` 与 `projectWaitingReasons`/`validCompiledEnvelope` 导出，同步更新 `docs/design/stage1-kernel-spec.md` 与回归测试并通过全部 4 项 `pnpm` 门禁。

### 切片 2A · 宿主边界与编译契约（先证实真实编译器边界）
- **交付模块**：
  - `packages/plugin-sdk`（完整纯编译输入与能力接口）；
  - `packages/protocol`（NDJSON JSON-RPC 2.0 双向帧长控制、握手、方法/错误码契约与跨语言测试向量）；
  - `packages/runtime` 最小驱动子集（Blob CAS、安全受限 staging 交接、`builtin:router@1` 及运行时插件配置夹具、三模式纯编译预览与字段级 Diff、原子 `submit(expectedEnvelopeDigest)`、常驻 stdio 服务端）。
- **退出硬门禁**：
  1. **真实编译器 LLVM IR 优化与跨进程验证**：
     - 本地 **Python 薄宿主**使用固定 `clang++` 从含确定性数值校验用例的真实 C/C++ 计算内核导出基线 LLVM IR（`.ll`/`.bc`），执行**预先指定且在该样本上可观测生效的 `clang++` 优化步骤**（保存优化前后 IR 摘要并断言 `optimizedDigest !== baselineDigest`、工具链版本、优化参数及能证明优化生效的证据）；
     - 经公开对象交接接口与常驻 stdio Driver 完成协议/CAS 往返；
     - **彻底关闭原 Python 宿主进程与 Driver 进程**，由全新独立验证进程仅凭优化后 IR 摘要经公开对象交接接口取回 IR，用冻结 harness 与固定 `clang++` 重新编译并运行确定性数值用例与参考结果逐项核对通过；
  2. **预先登记的延迟预算与分项实测报告**：
     - **冷启动**：自启动新 Driver 进程至收到首次成功 `initialize` 响应，须 **≤ 500 ms**；
     - **常驻热往返**：握手后使用代表性真实 IR 执行 **≥ 100 次**预先定义的完整协议 + CAS 往返（写明每次包含的导入/导出/摘要校验/IR 字节数，并**分别记录首次写入未命中与同摘要缓存命中**，绝不拿命中掩盖首次写入成本），报告样本数、`p50` 与 `p95`，要求 **p95 ≤ 15 ms**；
     - `clang++` 优化、重编与验证耗时单列，不与纯传输+CAS 混淆；
     - 严禁用 `clang++ --version`、协议 ping、原 IR 原样透传或玩具 JSON 结项；任一功能或延迟预算未达标，立即在 2A 复审协议/FFI 边界。
  3. **预览与 `builtin:router@1` 确定性测试**：覆盖普通 Run 首个显式节点（无检查点）`preview(mode:'activation')`、同一草稿配不同 `newRunId` 得到逐字节相等的 `envelopeDigest`、预览后修改策略导致 `submit(expectedEnvelopeDigest)` 返回 `stale_conflict` 且激活维持 `awaiting_submit`、以及 `builtin:router@1` 全规则与错误路径。

### 切片 2B · 单机持久化、双 Shell 插件与崩溃恢复
- **交付模块**：
  - `packages/runtime` 完整单机引擎：固定 inode OS 排他锁与 `driver.sock` 薄转发、SQLite 6 表短事务、`pins` + `<dataDir>/git-repos/` 持久受管 Git 仓库、工作区安全路径与 Debug 独立副本隔离、`shell-exec@1`、`shell-evaluator@1`（含独立 `VerifiedEvalManifest` 核验）、POSIX 单监督器两阶段放行启动与全路径停写证明、6 级优先序崩溃恢复与 `recheck_recovery`；
  - `packages/cli`：完整 `adf` CLI（不含 `compare`，`initialize.capabilities.controlledCompare: false`）。子命令参数可由 `--params <JSON 或文件>` 或对应 kebab-case 参数提供；`--data-dir`、可重复 `--repo`、可重复 `--allow-read-root` 及 `--json` 通用。
- **退出硬门禁**：
  1. **四轮确定性黄金场景（`C1 → C1 → C3 → C3`）**：
     - 4 轮 `best_evaluated` 真实编译/评测循环；刻意留下旧可执行文件并让第 4 轮候选编译失败；断言第 4 轮返 `succeeded + EvaluationReport(hardGatePassed: false, failureCategory: 'candidate_compile_error')` 且 `Incumbent` 保持为 `C3`；
     - 删除全部临时构建目录及临时 Git 副本并重启 Driver 后，分别验证凭摘要取回文件 Blob **`C3`** 并通过独立硬验证，以及凭受管 Git 仓库 pin 取回 `git-ref` 提交且源 Git 仓库 refs/config 零污染。
  2. **全量故障注入与安全矩阵**：
     - 两个竞争者同时接管锁、以及“所有者刚持锁尚未监听 socket”窗口；
     - `start` 已提交但派发前立刻 `cancel`（验证 `executions` 同事务建行不丢 `stop_fence`）；
     - `phase = 'launched'` 刚提交、写入 `GO` 字节前崩溃；
     - 结果已落盘但未提交内核前崩溃（恢复后幂等补交不丢）；
     - **主业务进程以 exit 0 正常退出但孙进程仍持续写文件**（验证绝不提前收集输出或释放 `writeScope`）；
     - 停止宽限期内子进程退出但孙进程仍存活且写入（验证直到整组被 `SIGKILL` 停净后才报 `stopped`）；
     - 停止墓碑触发后的迟到成功回报被彻底拦截；
     - `running` 与 `stopping`（含 `cancelled` 终态 Run）两条恢复路径；
     - 未知身份/疑似 PGID 复用进入 `needs_recovery`（保持该 Attempt 写锁、绝不盲杀或自动重派、其他独立 Run 可继续运行、经 `recheck_recovery` 核实后解锁）；
     - 双客户端并发同键重试 `fork` 仅创建一个 Run，同键异载返 `idempotency_conflict`；
     - `production` Fork 分别以 `production` 与 `debug` 为源调用 `DriverService.fork`，统一返 `-32021 / production_fork_not_supported`；
     - 单条超限 `RunInitialized` 经 CAS 溢出完整补读不卡死游标；预览摘要 === 实际下发摘要。

### 切片 2C · 本地 Web 调试视图、受控对照与真实 Codex 端到端闭环
- **交付模块**：
  - `compare` 受控 `EvalGate` 8 项机械核验与 CLI `compare` 命令（开启 `initialize.capabilities.controlledCompare: true`）；
  - `127.0.0.1` 轻量 Web 4 交互面（Host / `X-ADF-Session-Token` / `Origin` 全覆盖防护与双轨刷新）；
  - `codex@1` 非交互 `codex exec` 适配器。
- **退出硬门禁**：
  1. **Web 四面与安全防线验收**：全部交互走正式命令路径；验证非法 Host、缺失令牌、非法 Origin 被 `403` 拦截；验证纯文本防 XSS 与禁用 Web 任意路径读写；
  2. **Loop 内静止检查点 Fork 与受控 `EvalGate` 正反对照**：
     - Loop 内静止检查点 Debug Fork 继承 `Incumbent` 与剩余预算，改后缀可续测，改前缀返 `fork_prefix_incompatible`，父 Run 与源工作区零污染；
     - 用**两组固定提案**分别验收受控 `accept` 与 `reject`（保留 Kernel `reasonCode`）；
     - 故意制造起始预算不符、检查点不符、`evalSpecDigest` 不符或事后改阈值时，`compare` 明确返 `comparable: false` 及原因清单；
     - 断线按 `eventSeq` 补读、同一 `decisionId` 重试幂等通过、对已关闭 Gate 发新决策或旧 `expectedIterationFrameId` 打断返回 `stale_conflict`。
  3. **1 次真实获授权的非交互 `codex exec` 端到端闭环**：
     - 真实获授权非交互 `codex exec` 消费冻结 `CompiledEnvelope`，在满足 §5.4 隔离边界的工作区产出真实候选，直接交由 2A 的真实验证器评估；
     - 留存脱敏验收记录（含实际 `envelopeDigest`、实测 `codex --version`、候选 `ArtifactRef`、真实验证器 `EvaluationReport` 与完整事件序列；结果如实记录，不要求必须提分，但必须证明真实产物贯通验证与归因链）；
     - 常规 CI (`pnpm test`) 保持 100% 离线确定性夹具，真实 Codex 验收通过独立显式脚本触发。

#### 切片 2C 复审补充约束

- `codex@1` 仅允许 `activationMode: 'explicit'`，其 `submit` 必须携带非空且匹配重新编译结果的 `expectedEnvelopeDigest`。缺少确认摘要返回 `-32602 / invalid_params`。默认执行超时为 300000 ms。
- Codex 可执行文件属于宿主可信配置：`DriverOptions.trustedCodexExecutables`（CLI 可重复 `--codex-executable <path>`）与默认从宿主 PATH 发现的单个真实路径共同构成白名单；宿主可通过 `allowSystemCodex: false` 禁用 PATH 发现。编译、预览版本探测和执行均检查真实路径，未经授权返回 `-32022 / validation_failed`，不得派生 Codex 进程。
- Codex 输入、输出及保留的最终消息文件以规范化相对路径核验冲突；输出目标在执行前不得存在，最终消息必须非空，缺失声明输出不得报告成功。
- 受控对照检查目标 Loop 内每个已编译 Attempt 的权限摘要（包括生成器及路由器）；评测器还须匹配冻结清单。无 compiledContext 的编译失败或已取消 Attempt 不纳入权限核验。外部基线不能仅凭自报 provenance 判定可比：冻结 CAS 评测清单的可选 `verifiedBaselines` 必须包含匹配的 `candidateDigest`、`generatorEnvelopeDigest`（均为 SHA-256）和非空 `source`。2B 独立评测兼容未登记清单；有登记清单时必须匹配。
- Web 响应按宿主根目录脱敏并保留相对后缀，未知敏感绝对路径使用稳定摘要区分；Fork 轨迹从恢复的 Loop 候选计数和 incumbent 索引重放，仅标记实际成为 incumbent 的新候选。


### Linux Candidate 安全契约更新（目标 B）

Linux 的生产和 Debug 候选均只看到尝试 build 子目录、受信系统工具和最小系统配置；
不再给生产候选整棵宿主只读视图。验证器仍在受信宿主进程中读取冻结清单，并在独立
build 下物化候选需要的输入；原验证器、测试集和 handoff 不挂载给候选。Linux
候选运行器先要求 Landlock ABI ≥ 3，再通过固定系统 Bubblewrap 建立私有 namespace，
内层原生入口必须成功施加 Landlock 才执行候选；不允许单层或空后端降级。
两层失败、缺工具或内层状态证据缺失均返回 125。Linux 内部受信退出状态协议区分
正常失败与 namespace 启动失败，外部正常非零候选失败统一返回 1，既有 125/126/127/71
基础设施分类不变。冻结信封记录计划后端，执行时实际预检必须匹配；旧未冻结后端
的未启动信封需重新编译确认。验收见 [Linux isolation](../engineering/linux-isolation-acceptance.md)。
