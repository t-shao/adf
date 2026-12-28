# ADF 实现参考

[架构设计](overview.md) · [外部工作流指南](../guides/external-workflows.md) · [模块依赖](#模块依赖) · [代码导航](#代码导航) · [官方工作流样例](#官方工作流样例) · [恢复语义](#检查点回执与原始产物) · [扩展指南](#四个扩展维度) · [演进规划](#goal-与-hyperagent)

## 模块依赖

下表按各包 `package.json` 的 `dependencies` 列出仓库内直接依赖，省略公共前缀 `@adf/`。运行时可以把结果交回调用方，代码依赖方向仍从左列指向中列。

| 工作区包 | 直接依赖 | 核心职责 |
|---|---|---|
| [cli](../../packages/cli/package.json) | `runtime`、`protocol`、`kernel` | 组合模板宿主、命令行、stdio 和 Inspector |
| [runtime](../../packages/runtime/package.json) | `plugin-sdk`、`experiment`、`protocol`、`kernel` | 图工厂、编译器、插件、本机执行、存储、项目服务与可选追踪 |
| [protocol](../../packages/protocol/package.json) | `experiment`、`kernel` | RPC 类型、校验、传输与错误契约 |
| [plugin-sdk](../../packages/plugin-sdk/package.json) | `kernel` | Runner、Evaluator 和宿主授予的执行能力接口 |
| [experiment](../../packages/experiment/package.json) | `kernel` | 冻结实验计划、核验证据、执行验收规则 |
| [kernel](../../packages/kernel/package.json) | 无运行时依赖 | 数据类型、规范化摘要与校验 |

**仓库外围。** [Python 客户端](../../clients/README.md)通过 stdio 调用宿主。[工单](../../benchmarks/workflow-ticket-import/langgraph/README.md)、[GEPA](../../benchmarks/gepa-compiler-prompt/README.md) 和 [Memory 实验](../../benchmarks/memory-hindsight/README.md)用于验证不同组合，[fixtures](../../fixtures/README.md) 提供共享测试数据。可选的 [OTel](../engineering/tracing.md) 向外输出观测信号，不参与执行决策。

## 代码导航

| 要查的问题 | 实现入口 | 职责 |
|---|---|---|
| 请求从哪里进入 | [CLI 分流](../../packages/cli/src/entry.ts) · [stdio](../../packages/cli/src/stdio.ts) · [工作台](../../packages/cli/src/web/workbench.ts) · [工作流预览](../../packages/cli/src/web/workflows.ts) · [Inspector](../../packages/cli/src/web/inspector.ts) | CLI 启动模板或外部图，Python 经 [stdio 协议](../../packages/protocol/src/index.ts)选择登记的 profile，工作台与 Inspector 提供图预览、路径回放、逐轮对比与受控操作 |
| 谁能授予权限 | [Workflow Host](../../packages/cli/src/workflow-host.ts) · [外部图登记](../../packages/cli/src/workflows/registration.ts) · [HostPolicy](../../packages/runtime/src/policy.ts) | 固定输入、程序与已登记工作流版本，核对节点摘要、审批、取消和恢复 |
| 哪个节点启动任务 | [工作流操作端口](../../packages/runtime/src/host/workflow-worker.ts) · [TaskWorker](../../packages/runtime/src/worker/task-worker.ts) | 将业务端口映射到任务，校验身份、信封与返回产物 |
| 命令如何执行 | [Compiler](../../packages/runtime/src/compiler.ts) · [RunnerPlugin](../../packages/plugin-sdk/src/types.ts) · [本机后端](../../packages/runtime/src/worker/local-backend.ts) | 编译执行描述，适配工具，监管进程和工作区 |
| 经验与 RSI 如何闭环 | [项目宿主](../../packages/runtime/src/host/project.ts) · [开发反思](../../packages/runtime/src/host/rsi/reflection.ts) · [假设与分区](../../packages/runtime/src/host/rsi/hypothesis.ts) | 按角色冻结 Memory 快照、消费开发轨迹提出单假设提案、按三分区组织留出对照并管理 `stable` 版本账本 |
| 证据如何复核 | [Kernel](../../packages/kernel/src/types.ts) · [Experiment](../../packages/experiment/src/evidence.ts) | Kernel 提供零运行时依赖的数据和摘要契约，Experiment 核验归因并应用验收规则 |

**还有两条入口。** [工单导入](../../examples/ticket-import/host.mjs)通过独立启动程序运行，使用专用[任务适配器](../../benchmarks/workflow-ticket-import/langgraph/task-adapter.mjs)和固定夹具。嵌入式 JS/TS 程序可直接组合 [`@adf/runtime/host`](../../packages/runtime/src/host/index.ts) 导出的图工厂与执行组件，自行承担授权、审批和持久化责任。下文的目录结构和命令针对本机模板。

## 一次运行如何推进

![模板执行路径与运行目录中各类恢复记录的对应关系](adf-components.svg)

1. **读取配置。** 宿主把 YAML 展开成输入、轮数和执行节点。策略按节点摘要授权，可另设验证器摘要白名单。若选用了已发布资产，先解析版本，再核对实际节点。宿主将输入写入 CAS，创建运行清单。
2. **启动图。** 宿主以 `runId` 作为 LangGraph 的 `thread_id`，使用同步检查点。只有图决定下一条边。业务操作通过 `WorkflowWorker` 提交角色、操作键、节点和输入引用。内置图的选优和条件路由无需启动进程。
3. **核对执行内容。** 宿主补上运行身份和清单摘要。Compiler 将节点与输入编译为执行信封（`CompiledEnvelope`）。Codex 和 AGY 按角色核对执行授权。默认暂停并展示信封供审批，AGY 单次浏览器登录即使有预授权也会暂停。复用[专用登录](../design/agent-trajectories.md#复用本机专用登录)时，审批显示登录标识，仍按现有规则核对角色预授权。获批后，TaskWorker 重新编译，比对已批准的摘要，任何变化都会阻止执行。
4. **执行并回传。** TaskWorker 查询原任务。新任务由本机后端登记并调用插件，已有任务按回执处理。后端提交前校验结果，TaskWorker 读回后再校验输出。操作层记录产物身份、核对来源，并把引用或评测证据返回图。

## 官方工作流样例

核心包 `@adf/runtime` 与 `@adf/cli` 不再内置具体业务工作流。原先内置的[编译优化](../../examples/compiler-opt/README.md)与[缺陷修复](../../examples/bug-triage/README.md)已抽离到 `examples/` 作为独立的 `RegisteredWorkflow` 样例存在（与最小样例 [registered-workflow](../../examples/registered-workflow/README.md) 及 [ticket-import](../../examples/ticket-import/README.md) 同级）。两者均受 `budget.maxIterations` 限制，CLI 接受 1 至 64 的整数。

![编译优化从 prepare 到 generate、evaluate、select，可继续生成或复制胜者。缺陷修复从 reproduce 到 diagnose、review，批准后循环 fix 和 verify。](adf-overview.svg)

### compiler-opt

- `prepare` 校验评测规格并复制基线。每轮 `generate` 接收基线和可选的当前最优产物，`evaluate` 产出绑定候选来源的报告。
- `select` 只考虑通过硬验证且主指标为有限数值的候选。按 `maximize` 或 `minimize` 严格改善才替换，平分保留先前结果。达到可选的 `routerThreshold`（含相等）时以 `target_met` 结束迭代。
- 用完轮数且有合格结果时返回 `budget_exhausted`。此时与达标早停一样，`consume` 复制胜者并核对摘要。全程没有合格结果时返回 `no_valid_candidate`，跳过 `consume`。拒绝生成审批则直接 `rejected`，即使已有 `winner`，也不会产生 `consumed`。

### bug-triage

- `review` 审核诊断，使用 Shell 诊断时也会暂停。它与 Codex 或 AGY 的执行审批相互独立。拒绝任一审批都会以 `rejected` 结束。
- `fix` 接收复现结果、诊断和可选的上轮候选。`verify` 退出码 0 表示 `verified`，1 表示未通过，有剩余轮数才重试。其他普通退出码表示验证器出错，返回 `aborted`，不写验证反馈。
- **同名终态的含义不同。** 此处 `budget_exhausted` 返回的是最后一次未通过验证的候选，不能把它当成修复成功。见[退出码与旧回执兼容规则](../design/workflow-host.md#修复验证的退出码)。

## 检查点、回执与原始产物

一次模板运行占用一个私有目录。各存储回答不同问题，不跨库假定原子提交。

| 位置 | 保存什么 | 恢复时如何使用 |
|---|---|---|
| `workflow-manifest.json` | 版本、运行 ID、工作流描述、策略摘要和 Runner 绑定，可选发布版本和 Memory 快照 | 核对原运行条件，沿用固定的步骤和输入 |
| `graph.sqlite` | LangGraph 状态、待执行节点、中断和待提交写入 | 定位恢复点，识别当前审批 |
| [`receipts.sqlite`](../../packages/runtime/src/storage/receipt-store.ts) | 任务绑定、进程回执、审批决定、取消记录、产物描述索引 | 核实已经发生的操作，拒绝身份冲突 |
| [`blobs/sha256/`](../../packages/runtime/src/storage/blob-store.ts) | 按内容寻址的输入、资产、产物与报告 | 用摘要读取原件，用产物描述核实生产者与父产物 |

### 如果任务已完成，图还没写入检查点

假设第 2 轮评测刚提交回执，宿主随即退出。恢复时图可能再次进入 `evaluate`。同一运行、阶段和轮数会生成相同操作键，TaskWorker 用它定位原尝试，再核对清单、输入和信封摘要。

| 查到的任务状态 | 处理方式 |
|---|---|
| `absent` | 仅 `executeStep` 可以登记新任务，`recoverStep` 拒绝补发 |
| `completed` | 校验产物、报告和候选归因，复用结果。上例走这条路径 |
| `not_confirmed` / `needs_recovery` | 仅核对原尝试。仍无法确认就停止推进，不能据此判断进程仍在运行 |
| `failed` / `stopped` | 原任务终止，不重发 |

审批决定先写回执再恢复图。取消先阻止新任务和迟到提交，确认停写后才标为 `cancelled`。幂等范围限于原目录内的任务，外部服务的写入仍需独立幂等键和对账。详见[本机运行指南](../design/workflow-host.md#workflow-host-cli)。

## 跨运行反馈与资产发布

[项目宿主](../../packages/runtime/src/host/project.ts)在独立项目目录维护 `memory.sqlite`。它保存开发反馈、冻结记录和 RSI 日志。单次运行保留自己的清单与 CAS。两种复用方式共享[开发证据](../../packages/runtime/src/host/feedback/evidence.ts)，生效条件不同。

![开发反馈分两路复用。Memory 冻结角色目录供按需读取，RSI 提名新资产并单独进行留出验收，经所有者发布后由新运行按摘要选用。](adf-feedback.svg)

- **复用经验。** 模板或已登记外部图声明 `memory.topics`，宿主限定项目、主题与评测契约。运行开始时按角色冻结目录和详情，审批者可查全部内容。Codex 启动时只收到目录，再按 ID 读取详情。可选 Hindsight 辅助检索，本地记录负责核验来源。目录入选、实际读取和反馈写入是三件事，见 [Memory 排查指南](../design/workflow-memory.md#排查记忆是否生效)。
- **变更资产。** 受信宿主依据开发测量、观察记录或授权的开发轨迹（`ProjectRsi.suggest`）提出针对单个角色的一份 Prompt 或 Skill 文本变更。严格模式锁定单假设（含 2048 字节改动预算）与 `development / selection / final` 样本三分区；独立留出对照冻结基线与评测条件，若有动态记忆，两侧共享同一只读快照。通过 EvalGate 或工作流验收规则后仍需所有者明确发布。新运行可显式跟随 `stable` 或锁定历史版本并重新授权，回滚与撤销均不改写在途运行。见 [RSI 提案与发布](../design/workflow-rsi.md)。
- **数据边界。** 留出证据不得进入开发反馈、规划或反思，验证侧强制关闭轨迹采集。[GEPA 基准](../../benchmarks/gepa-compiler-prompt/README.md)演示外部提案与独立验收。[OTel](../engineering/tracing.md)只记录观测信号，丢失采样不会改变执行、恢复或判定。

## 四个扩展维度

| 维度 | 目前可用 | 扩展边界与尚存限制 |
|---|---|---|
| 01 Workflow | 原生 `StateGraph`、条件路由、中断、并行汇合 | 图调用业务操作。可通过[外部工作流登记](../../packages/cli/src/workflows/registration.ts)（见[示例](../../examples/registered-workflow/README.md)）或[本机适配表](../../packages/cli/src/templates/registry.ts)接入工作台预览、回放与评测；[宿主执行入口](../../packages/runtime/src/host/graph-session.ts)供内置适配器与[自定义图](../../packages/runtime/tests/graph-session.test.ts)共用。最小独立流程可参考[工单示例](../../benchmarks/workflow-ticket-import/langgraph/workflow.mjs) |
| 02 Runner | [RunnerPlugin](../../packages/plugin-sdk/src/types.ts) 按 `id@version` 注册。模板支持 `shell-exec@1`、`shell-evaluator@1` 和显式授权的 `codex@1`、`agy@1` | AGY 仅支持文件输出（`standard` 下位于沙箱内；动态 Memory、人工建议与 RSI 文本资产目前限 Codex）。内置 Router 未获工作流宿主准入，路由由图处理 |
| 03 Execution Backend | [WorkerPort](../../packages/runtime/src/worker/worker-port.ts) 提供执行、查询、恢复和整次运行取消。[本机后端](../../packages/runtime/src/worker/local-backend.ts) 监管进程与隔离 | 测试队列只验证契约。生产环境只接入本机，容器、远程节点和设备队列仍在规划中 |
| 04 Evaluation | [Evaluator](../../packages/plugin-sdk/src/types.ts) 测量，宿主发布 EvaluationReport，[EvalGate](../../packages/experiment/src/gate.ts) 作出采纳决定 | 普通流程与[编译器 Prompt 对照样例](../../examples/compiler-opt/prompt-pair.mjs)共用证据契约。当前生产适配器为 Shell 验证器，通用历史图分叉仍未开放 |

图并行度只控制流程推进。设备配额、排队与独占由执行后端负责。LangGraph JS 1.8.1 的动态 `Send` 在 `maxConcurrency: 1` 下可能漏派，[工单并行示例](../../benchmarks/workflow-ticket-import/langgraph/README.md#concurrency-limit)拒绝该组合。

### Runner 扩展指南

一次任务经过三处边界。以 Codex 为例，模板能生成配置，只有宿主明确绑定可执行文件并通过准入后，TaskWorker 才能启动它。

1. **实现插件。** 按 `id@version` 实现 `validateConfig`、纯函数 `compile` 和 `execute`。可选 `dryRun` 只读，`collectResult` 只恢复结果，禁止重新执行。命令参数、输入资产和输出解析留在插件内。Shell 等普通命令由[注册表](../../packages/runtime/src/plugins/registry.ts)直接登记。
2. **声明 Agent 的宿主适配。** 在[受信适配器目录](../../packages/runtime/src/plugins/agent-adapters.ts)登记插件、模板能力、凭据作用域、工具链探测、隔离启动与清理路径。编译器冻结工具链事实，执行器按同一版本准备进程，取消路径也按该描述清理。已知 Agent 的未知版本拒绝执行。宿主代码随构建发布，工作流无权加载新适配器或传入启动钩子。
3. **单独授权。** [准入清单](../../packages/runtime/src/host/runner-identities.ts)固定 Runner 版本和允许的 `memory`、`textAssets` 与 `guidance` 输入。离线评审只读这份声明。宿主仅为获准使用 Memory 且本次已授权的 Agent 绑定 `withMemory` 适配器。[宿主准入规则](../../packages/runtime/src/host/runner-policy.ts)决定哪些版本可以执行和产生可评测候选。`codex@1` 和 `agy@1` 独立准入，授权不可互换。CLI、Inspector 和 stdio 统一按 Runner ID 绑定程序和凭据，见[本机授权与审批](../design/workflow-host.md#agent-授权与审批)。审批身份包含版本，运行清单另绑定路径和文件摘要。

嵌入运行时使用 `new Compiler(registry, blobs, { toolchains: { codex: { executables: [path] } } })`。每个适配器的 `bind` 独立创建探测与启动函数，工具链只接受显式配置的程序。策略与 Git 验证器分别通过 `policy`、`gitVerifier` 选项传入。启动 Agent 时，TaskWorker 另需 `RunnerGrants` 中按 ID 绑定的程序，例如 `{ agy: { executable: path } }`。Shell 与评测器仍需通过宿主节点准入。

[开发轨迹](../design/agent-trajectories.md)在确认停写后封存 Codex 事件流或 AGY 同次会话的原生文件，沿用尝试索引和 CAS。[统一读取器](../../packages/runtime/src/host/trajectory.ts)按需调用 [ATIF SDK](../../packages/runtime/python/atif_trajectory.py)。图、审批、回执和评测均不依赖 Python 转换结果。

新增适配器时扩展 [Runner 合约测试](../../packages/runtime/tests/runner-contract.test.ts)，覆盖无进程编译、摘要稳定、无效配置、版本冲突和拒绝越权。真实隔离、审批、取消与回执恢复仍由完整门禁验证。切换兼容 Agent 应保持图拓扑和评分口径不变。

### Execution Backend 扩展指南

[工作流操作端口](../../packages/runtime/src/host/workflow-worker.ts)只得到执行步骤和读写产物身份的能力。宿主持有 [WorkerPort](../../packages/runtime/src/worker/worker-port.ts)，负责审批和绑定运行清单。[TaskWorker](../../packages/runtime/src/worker/task-worker.ts) 校验授权、编译信封、核对任务身份与候选来源、验证产物。后端持有实际资源和执行证据。

| 宿主操作 | 语义 |
|---|---|
| `previewEnvelopeDigest` | 为审批编译预览。Agent 执行、重放与恢复均须传入宿主批准的 `expectedEnvelopeDigest`，缺失或与重编译结果不符时拒绝。审批决定由宿主持久化，摘要只绑定执行内容 |
| `executeStep` | 唯一允许创建任务的入口。相同运行和操作键只对应一次尝试，重复调用复用已提交结果或进入核对 |
| `queryStep` / `queryRun` | 只读。按原请求核对任务，或查看取消状态和最近执行记录。不会启动进程、探测工具链或推进图 |
| `recoverStep` | 仅核对已存在的尝试。缺失、失败、停写或无法证实成功时拒绝返回结果，禁止补发 |
| `cancelRun` | 先持久化整次运行的取消请求，阻止新任务和迟到提交。只有确认停写才返回 `cancelled`。无法确认时保留 `cancel_needs_recovery`，可重复取消核验 |

接入后端时在受信宿主实现 `ExecutionBackend`，将实例传给 `TaskWorker`。按运行和尝试身份提供 `inspect`，在 `submit` 内原子抢占并持久化身份，`reconcile` 只查原任务。提交结果前调用宿主校验函数，提交后可独立查回同一回执。拒绝不支持的隔离与凭据组合。后端自行管理资源配额，本机每个数据目录只允许一个监管者。远程接单需要持久化外部任务映射和可核验的停写证据。

[后端合约测试](../../packages/runtime/tests/local-backend.test.ts)覆盖本机进程和仅存于测试中的内存队列。队列不运行脚本，不能用作隔离、跨进程持久化或设备调度的验收证据。

### Evaluation 扩展指南

普通运行在样例操作层（如 [compiler-opt/operations.mjs](../../examples/compiler-opt/operations.mjs)）调用已绑定的评测角色。传入候选、操作键和评测目标（清单摘要、主指标、方向），即可取得结构化证据。编译优化图根据硬验证与主指标选出本次运行的最佳候选。采纳一项策略变更需要独立的受控对照。

| 边界 | 输入和职责 | 验证方式 |
|---|---|---|
| 评测执行 | 实现版本化 `Evaluator.measure` 运行测量，`collect` 仅从已停止的进程结果和工作区恢复。返回正确性、有限数值指标、可选诊断 | [Shell 实现](../../packages/runtime/src/plugins/shell-evaluator.ts)核验冻结输入。验证器自身失败不产生成功报告，候选未通过测试仍可产生有效报告 |
| 评测事实 | [宿主适配器](../../packages/runtime/src/plugins/evaluator.ts)写入内容寻址的报告，绑定候选、生成器与评测器信封、评测规格 | [captureEvaluation 和 verifyEvaluation](../../packages/experiment/src/evidence.ts)在提交后和重新读取时核对摘要、父产物、尝试身份、版本与指标。检查点只需保留证据投影 |
| 验收决策 | [freezeExperiment](../../packages/experiment/src/controlled.ts)固定控制条件摘要、变更范围、两侧版本、评测器和 Gate。宿主从同一准备检查点读取两侧证据 | 先核对实验身份与两侧绑定，再调用纯函数 EvalGate。Gate 要求两侧评测器 ID、版本一致，且评测规格匹配。不同起点或缺失必要指标时不可比较，证据被篡改时直接报错 |

例如以延迟为主指标，`direction: 'minimize'`、`minImprovement: 2` 表示至少减少 2 个单位。用 `limits` 分别设置质量下限（`at_least`）与成本上限（`at_most`）。所有阈值均包含边界。硬验证失败时不采纳，主指标改善但超出成本上限时仍拒绝。单位、采样方法和工具版本由冻结清单约定。

新增测量逻辑时先判断现有验证器能否输出所需指标。新协议使用 `createEvaluatorPlugin` 包装实现，在[评测器目录](../../packages/runtime/src/plugins/evaluators.ts)登记并单独通过[宿主准入](../../packages/runtime/src/host/runner-policy.ts)。运行时仍要求受管执行、可核验的清单和 Candidate 隔离。参见[适配器合约测试](../../packages/runtime/tests/evaluator-contract.test.ts)和[对照测试](../../packages/experiment/tests/controlled.test.ts)。

实验摘要只能绑定宿主提交的事实。宿主负责限制实际变更范围、冻结工具链与基线、保存原始证据并隔离开发集和留出集。[GEPA](../../benchmarks/gepa-compiler-prompt/acceptance.mjs)在只读重开后验收，优化器不参与判定。

## 扩展边界

新增流程时，先写图和操作映射，复用现有执行器。若要开放为模板，还需在 CLI 添加配置解析和宿主准入。新增优化策略可通过外部提案器实现，接入监控只改观测出口。每次组合都要核对宿主授权与所需能力，缺少必要隔离、凭据或恢复保证时拒绝启动。

### 单次执行与跨任务观测

Python 和 CLI 按配置名提交输入、元数据与预算。首次初始化时使用[本机工作区](../../packages/cli/src/workspace.ts)文件锁，登记和幂等回执使用短事务，每个运行独占自己的写锁。并发进程数、资源分配和重启由调用方控制。工作台关闭不影响外部进程继续执行。

[运行目录](../../packages/cli/src/workflow-directory.ts)负责固定策略、输入和经验快照；[Run Archive](../design/run-archive.md) 通过宿主已有的回执与 CAS 连接一次执行的输入、输出、验证和可见活动；[运行查询](../../packages/cli/src/analysis/catalog.ts)从已启动的记录构造摘要，详情按需复核检查点和产物。Python 与浏览器共享[视图和分组规则](../../packages/cli/src/analysis/model.ts)，用户定义的业务字段只参与展示和分析。

### 工作台与工作流的边界

浏览器通过[工作台契约](../../packages/cli/src/web/contracts.ts)和[经验与版本视图](../../packages/cli/src/improvement/model.ts)读取宿主投影。共用的[分析计算](../../packages/cli/src/analysis/model.ts)与[通用标签映射](../../packages/cli/src/web/labels.ts)只处理数据；具体工作流的节点名称、条件分支与趋势由已登记工作流自行通过 `nodeLabels`、`publicRoutes`、`stepMetadata` 与 `trend()` 声明。宿主判断当前调用是否还能收到指导，实际执行始终重新核验授权。

新增本机模板还需注册受信节点及图适配。展示信息不会创建执行入口，也不会修改已冻结的运行清单。

旧 Driver、IR 和检查点的复现方法见[固定归档](../engineering/legacy-archive.md)。

## Goal 与 HyperAgent

**演进规划，尚未开放。** 用户可以继续直接执行指定的 Workflow。ADF 在框架层优先维护确定性任务状态机，节点内的自主探索与子任务推进由已准入的 Agent Harness 承担，而不引入无约束的 P2P 多 Agent 通信。对于有明确验收条件、但确实需要根据中间结果动态选择流程、按需返工或切换策略的任务，计划在 Workflow 外层提供可选的受控编排入口（Goal + HyperAgent）。指定 Goal 不会默认生成或执行未经审核的新图。

| 角色 | 职责与边界 |
|---|---|
| Goal | 定义可测量的成功条件、硬约束、允许变更的范围和总预算。宿主在执行前冻结这些条件。 |
| HyperAgent | 根据目标、剩余预算和开发证据，提议调用某个已登记的 Workflow、传入授权产物或停止。先用确定性规则验证决策接口，后续可由具备规划能力的 Agent 担任。 |
| Workflow Host | 只向规划者展示获准的工作流版本及其输入输出契约。逐次核对权限、审批、产物来源和剩余预算，记录决定并绑定执行回执。 |
| Workflow 与 Runner | LangGraph 负责外层决策循环和具体流程的调度。Runner 可在单次任务的授权范围内自主求解。规划者无权直接启动进程或加载任意图代码。 |
| Evaluation | 评测报告提供事实，宿主据此判断目标是否达成。受控策略对照另由 EvalGate 独立验收。留出证据不得进入规划或反思。 |

### 从编译优化开始验证

[编译优化样例](../../examples/compiler-opt/graph.mjs)已经能按正确性筛选候选、保留最优结果、达标早停和限制轮数。[生成操作](../../examples/compiler-opt/operations.mjs)接收基线与当前最优产物，尚无跨工作流的选择机制。[GEPA 实验](../../benchmarks/gepa-compiler-prompt/experiment.mjs)已演示开发反馈、预算预留与留出对照，预算记录仍由该实验单独管理。

1. **Phase 5A · 绑定一个工作流。** 用同一份输入、评测条件和总预算，对比固定策略与按开发结果选择两套预授权生成配置的规则策略。每轮生成前预留一次尝试（Trial），生成失败也计入预算，重试同一已提交请求不重复扣减，复用现有图的迭代控制，避免内外层重复循环。先验证按次数计量，记录候选、策略版本、评测和停止原因。预算耗尽时可以返回最优候选，但必须单列是否达标。
2. **Phase 5B · 选择和组合工作流。** 当同一目标确实需要不同流程时，再引入受信目录和 HyperAgent。例如先分析性能瓶颈，再选择代码优化或编译参数调优。由宿主管理父目标与子运行的关联、预算、取消和恢复。先验证串行委派，再考虑并行。
3. **后续 · 工作流演化。** 把反复奏效的调用路径作为新工作流提案。经宿主审核和独立对照后才能登记，不自动发布。

**进入下一阶段的条件。** 在相同预算下比较达标率、有效候选得分和实际评测次数。先用离线夹具验证正确性，再用代表性任务确认相对固定策略的收益。必须覆盖预算耗尽、无有效候选、越权拒绝、取消，以及回执已提交但检查点未写入时的恢复。重启不得重复派发或扣减预算，结果不明时先核对回执。若固定策略已足够，保留简单流程。
