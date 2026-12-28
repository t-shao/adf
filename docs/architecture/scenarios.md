# ADF 场景速查 · 各使用场景下的模块协作与排查

[架构设计总览](overview.md) · [模块激活矩阵](#跨场景模块激活矩阵) · [正常运行](#正常运行) · [多任务探索与工作台](#多任务探索与工作台) · [工作流调试](#工作流调试) · [经验积累](#经验积累) · [RSI 验收与发布](#rsi-验收与发布) · [外部接入与嵌入](#外部接入与嵌入)

这份速查手册按常见工程场景拆解各模块的调用顺序、数据边界、排查依据与源码入口。动手体验审批与恢复可先跑[本机审批示例](../design/quickstart.md)，体验多任务自主运行与工作台可直接跑[自主运行示例](../../examples/autonomous-runs/README.md)。

## 跨场景模块激活矩阵

不同场景复用同一套底座，只启用各自需要的模块和存储（`●` 必需，`○` 按需可选，`—` 不涉及）：

| 常见场景 | 接入方式 | 宿主管控 | LangGraph 图 | TaskWorker + OS 沙箱 | 运行目录 / Run Archive | Memory（项目库 + 只读 MCP） | RSI + EvalGate | OTel 旁路 |
|---|---|---|---|---|---|---|---|---|
| **1. 正常运行（单次算子优化）** | CLI / stdio | 内置宿主 `Workflow Host` | ● | ● | ● | — | — | ○ |
| **2. 多任务运行、建议与历史探索** | CLI / Python / 工作台（预览与回放） | `Workflow Host` + 工作区 | ●（含 `fork`） | ● | ●（含逐轮证据） | ○ | — | ○ |
| **3. 审批、调试与崩溃恢复** | CLI / 工作台 | 内置宿主 `Workflow Host` | ●（读取/续跑） | ●（核对或续跑） | ● | ○（沿用原快照） | — | ○ |
| **4. 跨运行经验积累（Memory）** | CLI / stdio / 嵌入 / 工作台 | 宿主 + `MemoryHost` | ● | ●（+ 只读 MCP） | ●（含原件归档） | ● | — | ○ |
| **5. RSI 资产验收与发布** | 嵌入宿主 / 工作台（显式授权） | `@adf/runtime/host` / 工作台 | ●（A/B 对照） | ●（沙箱评测） | ●（独立验证目录，双臂分线程） | ○（同快照只读） | ● | ○ |
| **6. 外部系统接入与登记外部图** | Python stdio / 外部图登记 / 嵌入 | `Workflow Host`（含 `serve-stdio`）/ 宿主基础库 | ●（内置或外部图） | ● | ●（工作区/stdio 含 `stdio-receipts`） | ○ | ○ | ○ |

## 正常运行

**目标是拿到本次算子 Kernel 优化的最优合格代码。** 使用 `compiler-opt` 时，不需要开启 Memory、配置 A/B 对照或准备独立测试集。下图按时间从上往下读，重点展示一轮“代码生成 → 沙箱评测”。

![调用方提交模板，Workflow Host 启动流程图，每轮经 TaskWorker 分别在 Agent 沙箱生成代码、在 Candidate 沙箱评测，选优后输出最终胜出代码。](adf-run.svg)

| 模块交互 | 传递什么 | 接收方做什么 |
|---|---|---|
| CLI / Python → [Workflow Host](../../packages/cli/src/workflow-host.ts) | CLI 传模板与策略路径；Python 经 stdio 传已登记的 `profile` 和幂等键 | 读取输入与轮数上限，按 [HostPolicy](../../packages/runtime/src/policy.ts) 核对节点摘要，把原始算子代码和运行清单固定到私有目录 |
| [流程图](../../packages/runtime/src/workflow/compiler-opt.ts) → [操作层](../../packages/runtime/src/workflow/worker-operations.ts) | 原始代码、当前最优代码、步骤去重编号（运行 ID + 阶段 + 轮次） | 解析产物引用，组装待跑节点与输入；使用 Codex 或 AGY 时核验逐次审批或预授权范围，Codex 的可选人工建议固定进本轮输入 |
| [TaskWorker](../../packages/runtime/src/worker/task-worker.ts) → [本机后端](../../packages/runtime/src/worker/local-backend.ts) | 运行身份、去重编号与待执行内容摘要（信封） | 核对批准摘要是否一致，登记新任务或复用已有回执；本机后端在 OS 沙箱内拉起并监管 Codex、AGY 或评测器，完成后写回执 |
| 评测器 → 操作层 → 流程图 | 带来源绑定的 `EvaluationReport`、正确性结果与加速比 | 核对报告确实对应这份候选代码与固定评测规格；按“先过正确性，再按 `speedup` 严格更优”更新最优候选，最后经 `consume` 节点输出最终胜出代码 |

例如优化直方图算子时，第 1 轮通过数值等价且加速 `1.2×`，第 2 轮虽跑出 `1.5×` 但在热点桶分布上算错。若预算为两轮且未早停，流程最终仍输出第 1 轮代码，结束状态为 `budget_exhausted`。判断本次结果时应同时查看 `status`、`winner` 和 `consumed`（最终交付产物）。

[查看两张内置模板的节点与循环](implementation.md#内置模板) · [模板与策略配置规则](../design/workflow-host.md#模板和策略如何对应)

## 多任务探索与工作台

**目标是用同一套工作流并行跑多个任务，在运行中补充建议，或从历史轮次分叉探索新思路，并在工作台预览流程图、回放执行路径并集中对比成果。** 完整演示见[自主运行示例](../../examples/autonomous-runs/README.md)与[原生 C++ 编译优化示例](../../examples/native-compiler/README.md)。

| 能力 | 触发入口与模块协作 | 关键约束与边界 |
|---|---|---|
| **按任务绑定动态输入** | CLI `adf submit` / Python `workflow.submit` → [工作区](../../packages/cli/src/workspace.ts) + [任务输入绑定](../../packages/runtime/src/host/task-inputs.ts) | 同一 `profile` 可传入不同 `text` / `json` / `file` / `directory` / `git`（支持 `snapshot` 快照或只读 `reference` 引用）、业务元数据与轮次预算；多进程共享工作区登记，各运行独占写锁 |
| **运行中注入人工建议** | Python `workflow.suggest` / 工作台（`--allow-guidance`）→ [建议存储](../../packages/runtime/src/storage/guidance.ts) → 下一轮 `adfGuidance` 输入 | 不中断重来，按角色顺序在回执事务内领取并固定到下一次调用输入；不修改长期资产、Memory 或执行权限 |
| **历史轮次探索分支** | `adf fork` / `workflow.fork` / 工作台（`--allow-explore`）→ [探索模块](../../packages/cli/src/exploration.ts) | 支持两种起点：`artifact` 模式取指定轮次候选作为新输入、允许换配置重跑；`state` 模式在原配置下继承当轮基线与历史最佳继续迭代；父运行数据只读不改写 |
| **工作流预览、回放与成果工作台** | `adf web --registry ...` → [工作台](../../packages/cli/src/web/workbench.ts) + [工作流预览](../../packages/cli/src/web/workflows.ts) + [运行目录查询](../../packages/cli/src/analysis/catalog.ts) + [Run Archive](../design/run-archive.md) | 默认只读，提供 [LangGraph 图预览、实际执行路径回放与逐轮指标对比](../design/workflow-host.md#工作流预览与运行回放)、成果视图（`adf.view/v1`）、自主表现配对分析（`adf.analysis/v1`）与运行关系图；启动、继续、分支、建议、记忆与 RSI 分别按开关授权 |

## 工作流调试

**先看流程为什么停，再查外部任务到底跑完没有。** 正常执行和调试共用同一个内置宿主 `Workflow Host` 与运行目录（模板默认使用 `standard` 部署与 `debug` 运行模式，独立 CLI 另支持[显式开发部署](../engineering/unisolated-deployment.md)）。下图列出查看 `status` 后的三条处理分支。

![从 CLI 或 Inspector 读取断点、回执和 CAS。等待审批时核对审批 ID，执行中断时核对进程与回执，取消未确认时再次确认进程退出。](adf-debug.svg)

跑完[本机审批示例](../design/quickstart.md)第 2 步后，可在同一终端查看状态或启动本机浏览器单次 Inspector（查看工作区请换用 `--registry`；默认只读，确需操作时再显式加 `--allow-decisions` 或 `--allow-cancel`）：

```bash
node "$cli" status --data-dir "$state" --policy "$policy"
node "$cli" web --data-dir "$state" --policy "$policy"
```

| 看到的现象 | 去哪里核查 | 接下来怎么做 |
|---|---|---|
| 已有完成回执，流程仍停在 `waiting_approval` | `graph.sqlite` 断点 + `receipts.sqlite` 审批项 | `bug-triage` 审核诊断，按 Agent 逐次审核提示词与权限；核对后仅对当前 `approval.id` 执行 `decide` |
| 状态为 `pending`，最近回执是 `not_confirmed` | `nextStage`、`executions` 与原宿主进程 | 先确认原宿主已退出，再用同一目录和策略执行 `resume`；若原任务结果仍无法证实，停下来核查，切勿换目录重发 |
| 评测回执已是 `completed`，流程还停在评测节点 | `graph.sqlite` 断点 + `receipts.sqlite` 去重编号 | `resume` 重新进入评测节点后，凭同一步骤去重编号核对清单、摘要和来源，直接复用既有报告，不重跑 |
| 任务都跑完了，但没有合格 `winner` | `EvaluationReport`、正确性结果与验证器退出码 | 区分“候选代码没过测试”和“验证脚本自身报错”；任务跑完不等于候选合格 |
| 需要排查哪一轮生成、审批或反思最慢 | [可选 OTel 时间线](../engineering/tracing.md) | 读运行目录内的 `trace-id`，按 `adf.run.correlation_id` 查跨次 CLI 调用链路；续跑与审批仍只以宿主库为准 |

`decide` 写完决定后会直接推进流程，通常不必再手动执行 `resume`。工作台不支持任意节点原地改图；要从历史轮次换思路继续跑，请使用[历史探索分支](../design/workflow-host.md#历史探索)。详见[回执状态处理表](implementation.md#如果任务已完成图还没写入检查点)。

## 经验积累

**让运行 B 在可控范围内参考运行 A 验证过的开发经验。** 两次运行各自用独立的运行目录，共享宿主策略授权的私有项目目录（`memory.sqlite`）。以 `compiler-opt` 的 `generator.memory.topics` 为例，项目库里的对应角色是 `generate`。

![运行 A 的评测结果经操作层核对后写入项目库，运行 B 启动时按角色冻结快照到 CAS，审批看全文，Codex 先看目录再经本机只读 MCP 按编号调取详情或归档原件。](adf-memory.svg)

| 阶段 | 参与模块 | 关键规则 |
|---|---|---|
| **1. 记下事实** | [操作层](../../packages/runtime/src/workflow/worker-operations.ts) → [MemoryRun](../../packages/runtime/src/host/memory/run.ts) → [FeedbackLedger](../../packages/runtime/src/host/feedback/ledger.ts) | 核对报告来源后记入加速比、验证结果及受信验证器标出的 `adf.strategy.<name>`；报错、拒批、原始源码和独立测试集数据不记入 |
| **2. 筛选并冻结** | [MemoryHost](../../packages/runtime/src/host/project.ts)（可选 [Hindsight](../design/workflow-memory.md#可选-hindsight)）+ [Run Archive](../design/run-archive.md) → 运行 CAS 与清单 | 新运行启动时按项目、流程、角色、主题和字节上限筛选；外部检索或归纳结果必须逐条核对本地有效来源；选中的目录、详情及获授权的[归档原件](../design/workflow-memory.md#按需查阅归档原件)冻结到本次 CAS，摘要写入清单 |
| **3. 审批、调取与追溯** | 宿主审批视图 + [本机只读 MCP](../../packages/runtime/src/host/memory/tool.ts) → `Codex` 会话 | 审批人看到全部可查详情；Codex 启动只拿紧凑目录，会话内按编号调用只读 `recall({"id":"M1"})` 读取详情或归档原件，每次读取写入 `memory-recall.jsonl`；工作台开启 `--allow-memory` 可按轮追溯，追加 `--allow-feedback` 后可纠正或撤回 |
| **4. 恢复不变** | `MemoryRun` 只读已冻结快照 | 后续轮次、审批和崩溃恢复始终沿用同一份快照，不重新查库或请求远端 |

排查“历史经验到底起作用没有”要分三步看：先看 `status.memory.roles` 确认哪些条目进了目录，再看 `memoryActivity`（会话、读取、拒绝与反馈计数）确认 Agent 有没有真的去读；而**读过不等于有效**，要验证一条经验是否真的提升效果，须走下面的 RSI 对照验收。登记的外部 `StateGraph` 同样可按固定评测契约绑定角色 Memory 并写回已核验的开发反馈（见[外部图的开发反馈](../design/workflow-host.md#外部图的开发反馈)）。

[配置本地反馈与策略标签](../design/workflow-memory.md#启用本地反馈) · [按需查阅归档原件](../design/workflow-memory.md#按需查阅归档原件) · [排查记忆是否生效](../design/workflow-memory.md#排查记忆是否生效)

## RSI 验收与发布

**判断针对算子生成（或修复）节点的某份 Prompt / Skill 改动值不值得正式发布。** 提案、验证、发布、回滚与撤销可由受信 JS/TS 宿主调用 `@adf/runtime/host` 发起，也可在显式授权的本机工作台（`--allow-memory --allow-rsi`，按需追加 `--allow-validate` / `--allow-publish`）完成对照验证与负责人确认；YAML 模板和 stdio 客户端不能越权发布。当前 `ProjectRsi` 资产演进限已准入文本资产的 `codex@1` 角色。

![基于开发记录或外部优化器提出单份 Prompt/Skill 改动，在独立测试集上做旧版与新版对照，经 EvalGate 或工作流验收规则校验后由负责人审批发布。](adf-rsi.svg)

RSI 的两条提案路径共用独立对照和发布审批；用于验收的两侧节点均关闭开发轨迹采集，评测回执不会成为下一轮反思输入：

- **路径 A · 项目内筛选与开发反思**：基于 `memory.sqlite` 里的开发实测，用 [`ProjectRsi.assess`](../../packages/runtime/src/host/rsi/project.ts) 按量化规则筛出跨多任务稳定有效的做法（或按人工观察提出假设），也可显式调用 [`ProjectRsi.suggest`](../design/workflow-rsi.md#仅用开发证据提出建议) 读取按尝试关联的开发 ATIF 轨迹、评测、资产原文与开发历史提出增量改动，并可挂载轻量审查器输出反例探针供人工复核；
- **路径 B · 外部优化器搜索**：由外部优化器（如 [GEPA 编译器 Prompt 基准](../../benchmarks/gepa-compiler-prompt/README.md)）在开发集上反复反思并提出候选 Prompt，但优化器不参与验收，最终仍交由 ADF 受信宿主跑独立测试集对照。

| 阶段 | 参与模块 | 不能越过的红线 |
|---|---|---|
| **提名** | [ProjectRsi](../../packages/runtime/src/host/rsi/project.ts)（[开发反思](../../packages/runtime/src/host/rsi/reflection.ts)或外部优化器如 [GEPA](../../benchmarks/gepa-compiler-prompt/README.md)） | 只基于开发记录提出改动，每次只改工作流中某一个 Agent 角色的一份纯文本 Prompt 或 Skill（含 `references/`）；严格模式须声明单假设（机制/证据/预测/保护条件）并遵守 2048 字节改动预算；开发高分和 Hindsight 建议不能替代独立测试 |
| **冻结** | [prepareCompilerHoldout](../../packages/runtime/src/workflow/compiler-holdout.ts) / [prepareLocalTrials](../../packages/cli/src/improvement/local.ts) → `ProjectRsi.propose` | 固定原节点、候选文本、环境配置 `controlsDigest` 与 `development / selection / final` 样本三分区，在项目事务内统一预留终测且严禁与开发记录重叠；若开记忆，旧版与新版共用同一只读快照 |
| **对照** | `ProjectRsi.runTrial` → [compiler-prompt-pair](../../packages/runtime/src/workflow/compiler-prompt-pair.ts)（或注册工作流本机对照）→ 复用 `StateGraph` + `TaskWorker` + OS 沙箱 | 严格计划经 `runTrial` 按样本至多派发一次；旧版（`baseline`）与新版（`proposed`）在独立验证目录分线程从同一起点生成候选并沙箱评测，验证侧关闭轨迹采集；测试集原始报告留在评测宿主，严禁回流反思或开发反馈 |
| **评审** | [RSI 评审](../../packages/runtime/src/host/rsi/gate.ts) + [EvalGate](../../packages/experiment/src/gate.ts) / [工作流规则](../design/workflow-rsi.md#由工作流定义验收规则) | 核对报告来源、同一起点和评测器一致；数值门禁（正确性 + 限制 + 提升幅度）或已登记的确定性工作流规则（`rsi.registerRule`）全部通过才进入待负责人审核，任一项不通过即拒绝 |
| **发布、回滚与撤销** | 受信宿主或授权工作台 → `publish` / `rollback` / `revoke`；新运行通过 `select` 加载 | 支持跟随 `stable` 稳定指向或锁定指定历史版本（发布摘要），加载后仍须重新核验节点授权；`rollback` 生成指回上一有效版本的新记录，`revoke` 永久撤销问题版本，均不影响正在运行的任务 |

[单假设和独立终测](../design/workflow-rsi.md#单假设和独立终测) · [受信宿主最小接入示例](../design/workflow-rsi.md#编译优化的最小接入) · [工作流自定义验收规则](../design/workflow-rsi.md#由工作流定义验收规则) · [稳定指向、回滚与撤销](../design/workflow-rsi.md#稳定指向与历史版本)

## 外部接入与嵌入

把 ADF 接入上层自动化平台、调度脚本、自定义 LangGraph 图或自有宿主时，有四种方式，控制权逐级放开：

| 接入方式 | 适合谁用 | 模块调用链 | 权限与边界 |
|---|---|---|---|
| **本机 CLI / 工作台** | 开发者 / CI / 跨任务复盘 | `packages/cli` → 内置宿主 `Workflow Host` → `StateGraph` → `TaskWorker` | 开箱即用，支持内置模板运行、任务提交、历史探索、图预览与回放、成果视图、工作台审批与受控 RSI 验证发布 |
| **Python / 外部系统 stdio RPC** | 上层调度系统 / Python 工程 | [Python 客户端](../../clients/README.md) → [stdio RPC (`adf.rpc/v1`)](../../packages/cli/src/stdio.ts) → `profiles.json` + `stdio-receipts.sqlite` → `Workflow Host` | 客户端只能选宿主提前登记好的 `profile` 并带幂等键，支持 `submit` / `suggest` / `fork` / `analyze`，无权指定任意程序、凭据或策略；响应丢失时用原幂等键对账 |
| **登记外部 LangGraph 图** | 自有业务流程团队 | 自有 JS/TS 启动入口 → `executeCli` / `serveWorkbench` 登记 [RegisteredWorkflow](../../packages/cli/src/workflows/registration.ts) → `Workflow Host` → 自有 `StateGraph` → `TaskWorker` | 业务代码只负责图路由与结果核验，复用 ADF 授权、OS 沙箱、回执恢复、工作台预览/路径回放、开发反馈与 RSI 验收；客户端不能上传可执行图（见[外部工作流示例](../../examples/registered-workflow/README.md)） |
| **JS / TS 嵌入自有程序** | 自定义宿主 / RSI 控制器 / 基准框架 | 调用方 → 宿主基础库 [`@adf/runtime/host`](../../packages/runtime/src/host/index.ts) → 自定义图（`advanceGraph`） / `RunArchive` / `MemoryHost` / `ProjectRsi` → `TaskWorker` | 跳过 CLI，直接组合自定义流程图、新后端与自定义 RSI 规则，同时由调用方自己承担授权校验、负责人认证和持久化责任 |
