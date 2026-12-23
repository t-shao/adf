# ADF 工作流架构

ADF 把流程、工具适配、执行环境和验收分开。以编译优化为例，图决定何时再生成一轮，Runner 把输入交给 Codex，本机执行后端监管进程，评测器再编译候选并产出报告。只有受控对照才需要 EvalGate。

![本机模板从宿主准入到图调度、受监管执行与独立验收的路径](adf-overview.svg)

图中编号标识扩展维度。沿箭头从左向右看任务执行，从右向左看回执返回。下半部分展开评测节点。工单示例使用自己的任务适配器，JS/TS 嵌入程序也可以直接构建图。

## 一次运行如何推进

1. **准入。** [Workflow Host](../../packages/cli/src/workflow-host.ts) 读取模板参数和宿主策略，核验节点、策略摘要和可执行文件。CLI、Python stdio 和[本机工作台](../design/workflow-host.md#本机工作台)共用这个入口。工作台默认只读，启动、审批、继续与停止独立授权。配置、提案和客户端不能指定任意图代码或授予权限。
2. **调度。** [宿主执行入口](../../packages/runtime/src/host/graph-session.ts)用同一运行身份推进原生图，持久化审批并核对中断。内置适配器和[自定义图](../../packages/runtime/tests/graph-session.test.ts)共用此入口。[compiler-opt](../../packages/runtime/src/workflow/compiler-opt.ts) 依次准备基线、生成、评测、选优，按条件继续或消费胜者。[bug-triage](../../packages/runtime/src/workflow/bug-triage.ts) 在复现和诊断后等待审核，再进入有界修复循环。只有 LangGraph 决定下一条边。YAML 提供参数，图定义只写一次。
3. **执行。** [工作流操作](../../packages/runtime/src/workflow/worker-operations.ts) 将角色、任务键、节点和输入引用交给 `WorkerPort`。TaskWorker 通过 [Compiler](../../packages/runtime/src/compiler.ts) 和 [PluginRegistry](../../packages/runtime/src/plugins/registry.ts) 校验配置、编译信封。Codex 在启动前核验逐次审批或已登记的自动授权范围。受信插件通过宿主能力访问受管进程、工作区和 CAS。
4. **回传。** 后端提交回执，操作层核对输出、生产者和血缘，再把结果交还图。评测节点同样使用受监管执行。普通工作流可以直接结束，无需 A/B 配置。

### 单次执行与跨任务观测

Python 和 CLI 按配置名提交输入、元数据与预算。首次初始化时使用工作区文件锁，登记和幂等回执使用短事务，每个运行独占自己的写锁。并发进程数、资源分配和重启由调用方控制。工作台关闭不影响外部进程继续执行。

[运行目录](../../packages/cli/src/workflow-directory.ts)负责固定策略、输入和经验快照。[运行查询](../../packages/cli/src/analysis/catalog.ts)从已启动的记录构造摘要，详情按需复核检查点和产物。Python 与浏览器共享[视图和分组规则](../../packages/cli/src/analysis/model.ts)。用户定义的业务字段只参与展示和分析。

### 检查点、回执与原始产物

| 保存位置 | 回答的问题 | 恢复规则 |
|---|---|---|
| LangGraph 的 `graph.sqlite` | 图执行到了哪里 | 恢复节点状态、下一步和中断位置 |
| [ReceiptStore](../../packages/runtime/src/storage/receipt-store.ts) 的 `receipts.sqlite` | 外部任务是否接单、完成或取消 | 核对任务键、输入和清单摘要。只有新任务可提交，已完成的复用回执，结果待定时先核实 |
| 本机 CAS | 哪份原件产生了这个结果 | 以摘要取回产物和报告，核对其身份与来源 |

若进程在任务完成后、图写入检查点前退出，恢复可能再次进入同一节点。此时以原任务绑定查回执，不能凭旧图状态重发。审批也先持久化再恢复图。取消先阻止新执行，核验进程组停止后才确认取消。详见[操作与恢复指南](../design/workflow-host.md#workflow-host-cli)。

## 四个扩展维度

| 维度 | 目前可用 | 扩展边界与尚存限制 |
|---|---|---|
| 01 Workflow | 原生 `StateGraph`、条件路由、中断、并行汇合 | 图调用业务操作。[本机适配表](../../packages/cli/src/templates/registry.ts)登记输入、角色、评测与可导出的轮次证据。新增流程从[工单示例](../../benchmarks/workflow-ticket-import/langgraph/workflow.mjs)开始 |
| 02 Runner | [RunnerPlugin](../../packages/plugin-sdk/src/types.ts) 按 `id@version` 注册。工作流模板允许 Shell Exec、Shell Evaluator 和显式授权的 Codex | AGY 和内置 Router 有实现，但未获宿主准入。路由由图处理。Claude Code 仅为扩展示例 |
| 03 Execution Backend | [WorkerPort](../../packages/runtime/src/worker/worker-port.ts) 提供执行、查询、恢复和整次运行取消。[本机后端](../../packages/runtime/src/worker/local-backend.ts) 监管进程与隔离 | 测试队列只验证契约。生产环境只接入本机，容器、远程节点和设备队列仍在规划中 |
| 04 Evaluation | [Evaluator](../../packages/plugin-sdk/src/types.ts) 测量，宿主发布 EvaluationReport，[EvalGate](../../packages/experiment/src/gate.ts) 作出采纳决定 | 普通流程与[编译器 Prompt 对照](../../packages/runtime/src/workflow/compiler-prompt-pair.ts)共用证据契约。当前生产适配器为 Shell 验证器，通用历史图分叉仍未开放 |

### 层间依赖与共享能力

[组件总览](../../README.md#分层组件架构)按职责分层。扩展时先定位流程、能力适配、执行环境或评测标准中需要变化的部分。

- L1 CLI、stdio、工作台将请求交给 L2 Workflow Host。工作台与 stdio 共用[本机工作区](../../packages/cli/src/workspace.ts)中的登记表和幂等回执。工作区锁只保护首次初始化，执行锁按运行隔离。浏览器仅使用[视图数据](../../packages/cli/src/web/contracts.ts)，时间线从当前检查点的父链读取。JS/TS 嵌入方也可以通过 [`@adf/runtime/host`](../../packages/runtime/src/host/index.ts) 组合组件，此时由嵌入方承担宿主授权和审批责任。
- L3 工作流通过 `WorkflowWorker` 请求任务。启用反馈时，[`WorkflowMemory`](../../packages/runtime/src/workflow/feedback.ts) 负责绑定输入、核对产物和提交验证结果。L4 的 `TaskWorker` 负责核对任务身份、调用编译器、检查回执与产物。它依赖 `ExecutionBackend` 契约，进程监管和工作区管理留在本机后端。
- L5 共享版本化引用和持久化证据。资产存储在按内容寻址的 CAS 中，运行清单和执行信封绑定输入。流程恢复读取图检查点，外部操作核对回执，受控实验复核产物与报告。
- [Run Archive](../design/run-archive.md) 通过宿主已有的回执与 CAS 连接一次执行的输入、输出、验证和可见活动。Workflow 组织轮次，工作台、Memory 和 RSI 分别投影已授权的证据。业务标识仍由用户定义。
- [项目宿主](../../packages/runtime/src/host/project.ts) 组合 [Memory](../design/workflow-memory.md) 和 [RSI](../design/workflow-rsi.md)。两者共享[开发证据](../../packages/runtime/src/host/feedback/evidence.ts)，保持同一事务内的复核和发布。Memory 按角色冻结目录与详情，Agent 适配器只获得目录授权和只读 Recall 工具。状态与 Inspector 区分选入目录、实际读取、拒绝和反馈写入。
- RSI 只读有效开发证据，单独追加提案、评审与发布记录。受控对照固定两侧输入与只读记忆，独立核验报告。通过后由所有者显式发布或回滚节点 Prompt 和 Skill。新运行按发布摘要选用，仍须授权实际节点和信封。
- `@adf/runtime` 组合图工厂、插件和宿主执行能力。`@adf/plugin-sdk` 定义插件接口，`@adf/experiment` 定义提案与验收规则。二者依赖零运行时依赖的 `@adf/kernel`，后者保留数据、摘要、校验和证据投影。调度已交给 LangGraph。
- 宿主掌握凭据、权限、隔离和启动许可。图并行度只控制流程推进，设备排队、配额与独占属于执行后端。LangGraph JS 1.8.1 动态 Send 可能在 `maxConcurrency: 1` 下漏派，维持该组合的拒绝规则。
- [GEPA](../../benchmarks/gepa-compiler-prompt/README.md) 仅用开发证据提出策略，留出评测独立进行。完整开发记录由宿主持久保存。当前基准不默认将整段会话注入反思。[可选 OTel](../engineering/tracing.md) 只输出观测信号，关闭或丢失采样不改变调度、恢复与验收。

## Runner 扩展指南

一次任务经过三处边界。以 Codex 为例，模板能生成配置，只有宿主明确绑定可执行文件并通过准入后，TaskWorker 才能启动它。

1. **实现插件。** 按 `id@version` 实现 `validateConfig`、纯函数 `compile` 和 `execute`。可选 `dryRun` 只读，`collectResult` 只恢复结果，禁止重新执行。命令参数、输入资产和输出解析留在插件内。Shell 等普通命令由[注册表](../../packages/runtime/src/plugins/registry.ts)直接登记。
2. **声明 Agent 的宿主适配。** 在[受信适配器目录](../../packages/runtime/src/plugins/agent-adapters.ts)登记插件、模板能力、凭据作用域、工具链探测、隔离启动与清理路径。编译器冻结工具链事实，执行器按同一版本准备进程，取消路径也按该描述清理。已知 Agent 的未知版本拒绝执行。宿主代码随构建发布，工作流无权加载新适配器或传入启动钩子。
3. **单独授权。** [准入清单](../../packages/runtime/src/host/runner-identities.ts)固定 Runner 版本和允许的 `memory`、`textAssets` 输入。离线评审只读这份声明。宿主仅为获准使用 Memory 且本次已授权的 Agent 绑定 `withMemory` 适配器。[宿主准入规则](../../packages/runtime/src/host/runner-policy.ts)决定哪些版本可以执行和产生可评测候选。注册 AGY 可以验证、编译其配置，不能获得 Codex 授权。当前 Agent 只准入 Codex@1。CLI、Inspector 和 stdio 统一按 Runner ID 绑定程序和凭据，见[本机授权与审批](../design/workflow-host.md#agent-授权与审批)。审批身份包含版本，运行清单另绑定路径和文件摘要。

嵌入运行时使用 `new Compiler(registry, blobs, { toolchains: { codex: { executables: [path] } } })`。每个适配器的 `bind` 独立创建探测与启动函数，工具链只接受显式配置的程序。策略与 Git 验证器分别通过 `policy`、`gitVerifier` 选项传入。启动 Codex 时，TaskWorker 另需 `RunnerGrants` 中的 `{ codex: { executable: path } }` 授权。Shell 与评测器仍需通过宿主节点准入。

新增适配器时扩展 [Runner 合约测试](../../packages/runtime/tests/runner-contract.test.ts)，覆盖无进程编译、摘要稳定、无效配置、版本冲突和拒绝越权。真实隔离、审批、取消与回执恢复仍由完整门禁验证。切换兼容 Agent 应保持图拓扑和评分口径不变。

## Execution Backend 扩展指南

[工作流操作](../../packages/runtime/src/workflow/worker-operations.ts)只得到执行步骤和读写产物身份的能力。宿主持有 [WorkerPort](../../packages/runtime/src/worker/worker-port.ts)，负责审批和绑定运行清单。[TaskWorker](../../packages/runtime/src/worker/task-worker.ts) 校验授权、编译信封、核对任务身份与候选来源、验证产物。后端持有实际资源和执行证据。

| 宿主操作 | 语义 |
|---|---|
| `previewEnvelopeDigest` | 为审批编译预览。Agent 执行、重放与恢复均须传入宿主批准的 `expectedEnvelopeDigest`，缺失或与重编译结果不符时拒绝。审批决定由宿主持久化，摘要只绑定执行内容 |
| `executeStep` | 唯一允许创建任务的入口。相同运行和操作键只对应一次尝试，重复调用复用已提交结果或进入核对 |
| `queryStep` / `queryRun` | 只读。按原请求核对任务，或查看取消状态和最近执行记录。不会启动进程、探测工具链或推进图 |
| `recoverStep` | 仅核对已存在的尝试。缺失、失败、停写或无法证实成功时拒绝返回结果，禁止补发 |
| `cancelRun` | 先持久化整次运行的取消请求，阻止新任务和迟到提交。只有确认停写才返回 `cancelled`。无法确认时保留 `cancel_needs_recovery`，可重复取消核验 |

任务身份由 `runId + key` 派生，回执另外绑定清单摘要、角色、节点、输入绑定和信封摘要。只有 `absent` 允许申请新任务。`not_confirmed` 表示有记录但没有终态证据，`needs_recovery` 表示结果不确定。两者都只能对账。`completed` 还须通过产物校验才能交给图，`failed` 和 `stopped` 禁止重发。图恢复到一个从未执行的节点时仍可正常申请新任务。

接入后端时在受信宿主实现 `ExecutionBackend`，将实例传给 `TaskWorker`。按运行和尝试身份提供 `inspect`，在 `submit` 内原子抢占并持久化身份，`reconcile` 只查原任务。提交结果前调用宿主校验函数，提交后可独立查回同一回执。拒绝不支持的隔离与凭据组合。后端自行管理资源配额，本机每个数据目录只允许一个监管者。远程接单需要持久化外部任务映射和可核验的停写证据。

[后端合约测试](../../packages/runtime/tests/local-backend.test.ts)覆盖本机进程和仅存于测试中的内存队列。队列不运行脚本，不能用作隔离、跨进程持久化或设备调度的验收证据。

## Evaluation 扩展指南

普通运行使用 [evaluationOperation](../../packages/runtime/src/workflow/worker-operations.ts)。传入候选、操作键和评测目标（清单摘要、主指标、方向），即可取得结构化证据。编译优化图根据硬验证与主指标选出本次运行的最佳候选。采纳一项策略变更需要独立的受控对照。

| 边界 | 输入和职责 | 验证方式 |
|---|---|---|
| 评测执行 | 实现版本化 `Evaluator.measure` 运行测量，`collect` 仅从已停止的进程结果和工作区恢复。返回正确性、有限数值指标、可选诊断 | [Shell 实现](../../packages/runtime/src/plugins/shell-evaluator.ts)核验冻结输入。验证器自身失败不产生成功报告，候选未通过测试仍可产生有效报告 |
| 评测事实 | [宿主适配器](../../packages/runtime/src/plugins/evaluator.ts)写入内容寻址的报告，绑定候选、生成器与评测器信封、评测规格 | [captureEvaluation 和 verifyEvaluation](../../packages/experiment/src/evidence.ts)在提交后和重新读取时核对摘要、父产物、尝试身份、版本与指标。检查点只需保留证据投影 |
| 验收决策 | [freezeExperiment](../../packages/experiment/src/controlled.ts)固定控制条件摘要、变更范围、两侧版本、评测器和 Gate。宿主从同一准备检查点读取两侧证据 | 先核对实验身份与两侧绑定，再调用纯函数 EvalGate。Gate 要求两侧评测器 ID、版本一致，且评测规格匹配。不同起点或缺失必要指标时不可比较，证据被篡改时直接报错 |

例如以延迟为主指标，`direction: 'minimize'`、`minImprovement: 2` 表示至少减少 2 个单位。用 `limits` 分别设置质量下限（`at_least`）与成本上限（`at_most`）。所有阈值均包含边界。硬验证失败时不采纳，主指标改善但超出成本上限时仍拒绝。单位、采样方法和工具版本由冻结清单约定。

新增测量逻辑时先判断现有验证器能否输出所需指标。新协议使用 `createEvaluatorPlugin` 包装实现，在[评测器目录](../../packages/runtime/src/plugins/evaluators.ts)登记并单独通过[宿主准入](../../packages/runtime/src/host/runner-policy.ts)。运行时仍要求受管执行、可核验的清单和 Candidate 隔离。参见[适配器合约测试](../../packages/runtime/tests/evaluator-contract.test.ts)和[对照测试](../../packages/experiment/tests/controlled.test.ts)。

实验摘要只能绑定宿主提交的事实。宿主负责限制实际变更范围、冻结工具链与基线、保存原始证据并隔离开发集和留出集。[GEPA](../../benchmarks/gepa-compiler-prompt/acceptance.mjs)在只读重开后验收，优化器不参与判定。

## 扩展边界

新增代码审查流程只编写图、操作映射和准入配置，复用现有执行器。新增优化策略只改外部提案器，接入监控只改观测出口。每次组合都要核对宿主授权与所需能力，缺少必要隔离、凭据或恢复保证时拒绝启动。

旧 Driver、IR 和检查点的复现方法见[固定归档](../engineering/legacy-archive.md)。

### 工作台与工作流的边界

浏览器通过 [工作台契约](../../packages/cli/src/web/contracts.ts) 和 [经验与版本视图](../../packages/cli/src/improvement/model.ts) 读取宿主投影。共用的[分析计算](../../packages/cli/src/analysis/model.ts)和[模板展示信息](../../packages/cli/src/templates/presentation.ts)只处理数据。具体工作流的阶段说明、端口名称和历史摘要格式集中在模板侧。未识别的工作流保留原始名称和正文。宿主判断当前调用是否还能收到指导，实际执行始终重新核验授权。

新增本机模板还需注册受信节点及图适配。展示信息不会创建执行入口，也不会修改已冻结的运行清单。

## Goal 与 HyperAgent

**演进规划，尚未开放。** 用户可以继续直接执行指定的 Workflow。对于有明确验收条件、但需要根据中间结果选择下一步的任务，计划提供可选的目标驱动入口。指定 Goal 不会默认生成新图。

| 角色 | 职责与边界 |
|---|---|
| Goal | 定义可测量的成功条件、硬约束、允许变更的范围和总预算。宿主在执行前冻结这些条件。 |
| HyperAgent | 根据目标、剩余预算和开发证据，提议调用某个已登记的 Workflow、传入授权产物或停止。先用确定性规则验证决策接口，后续可由具备规划能力的 Agent 担任。 |
| Workflow Host | 只向规划者展示获准的工作流版本及其输入输出契约。逐次核对权限、审批、产物来源和剩余预算，记录决定并绑定执行回执。 |
| Workflow 与 Runner | LangGraph 负责外层决策循环和具体流程的调度。Runner 可在单次任务的授权范围内自主求解。规划者无权直接启动进程或加载任意图代码。 |
| Evaluation | 评测报告提供事实，宿主据此判断目标是否达成。受控策略对照另由 EvalGate 独立验收。留出证据不得进入规划或反思。 |

### 从编译优化开始验证

[编译优化图](../../packages/runtime/src/workflow/compiler-opt.ts)已经能按正确性筛选候选、保留最优结果、达标早停和限制轮数。[生成步骤](../../packages/runtime/src/workflow/worker-operations.ts)接收基线与当前最优产物，尚无跨工作流的选择机制。[GEPA 实验](../../benchmarks/gepa-compiler-prompt/experiment.mjs)已演示开发反馈、预算预留与留出对照，预算记录仍由该实验单独管理。

1. **Phase 5A · 绑定一个工作流。** 用同一份输入、评测条件和总预算，对比固定策略与按开发结果选择两套预授权生成配置的规则策略。每轮生成前预留一次尝试（Trial），生成失败也计入预算，重试同一已提交请求不重复扣减，复用现有图的迭代控制，避免内外层重复循环。先验证按次数计量，记录候选、策略版本、评测和停止原因。预算耗尽时可以返回最优候选，但必须单列是否达标。
2. **Phase 5B · 选择和组合工作流。** 当同一目标确实需要不同流程时，再引入受信目录和 HyperAgent。例如先分析性能瓶颈，再选择代码优化或编译参数调优。由宿主管理父目标与子运行的关联、预算、取消和恢复。先验证串行委派，再考虑并行。
3. **后续 · 工作流演化。** 把反复奏效的调用路径作为新工作流提案。经宿主审核和独立对照后才能登记，不自动发布。

**进入下一阶段的条件。** 在相同预算下比较达标率、有效候选得分和实际评测次数。先用离线夹具验证正确性，再用代表性任务确认相对固定策略的收益。必须覆盖预算耗尽、无有效候选、越权拒绝、取消，以及回执已提交但检查点未写入时的恢复。重启不得重复派发或扣减预算，结果不明时先核对回执。若固定策略已足够，保留简单流程。
