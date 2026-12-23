# ADF 场景速查 · 模块协作与排查

[架构设计与完整案例](overview.md) · [正常运行](#正常运行) · [工作流调试](#工作流调试) · [经验积累](#经验积累) · [RSI 验收与发布](#rsi-验收与发布)

这份速查表按任务列出调用接口、可观察的状态和对应源码。需要动手验证审批与恢复时，可先运行[本机示例](../design/quickstart.md)。

## 正常运行

**目标是拿到本次运行的最佳合格候选。** 使用 `compiler-opt`，不需要开启 Memory、配置 A/B 或准备留出集。图中按时间从上向下读，重点展开一轮生成与评测。

![调用方提交模板，Workflow Host 启动图，图反复调用 TaskWorker 生成和评测，最后返回状态与产物引用。](adf-run.svg)

| 交互 | 传递什么 | 接收方负责什么 |
|---|---|---|
| CLI 或 Python → [Workflow Host](../../packages/cli/src/workflow-host.ts) | CLI 提供模板与策略路径，Python 提交已登记的 profile 和幂等键 | 解析输入，核对授权，把资产和清单固定在本次运行目录 |
| [图](../../packages/runtime/src/workflow/compiler-opt.ts) → [操作层](../../packages/runtime/src/workflow/worker-operations.ts) | 基线、当前最优候选、轮次对应的操作键 | 解析产物引用，绑定节点和输入。Codex 调用须先经过宿主的信封审批 |
| [TaskWorker](../../packages/runtime/src/worker/task-worker.ts) → [本机后端](../../packages/runtime/src/worker/local-backend.ts) | 运行身份、任务绑定和编译后的信封 | 登记新任务或核实原尝试。后端监管运行，插件适配工具，执行结果写入回执 |
| 评测器 → 操作层 → 图 | 评测报告、候选来源、硬验证结果与指标 | 核验报告与候选一致，按主指标选优，决定继续生成、复制胜者或结束 |

例如第 1 轮正确且加速 1.2 倍，第 2 轮虽测得 1.5 倍但正确性失败。若预算为两轮且没有早停条件，最终仍复制第 1 轮的候选，终态为 `budget_exhausted`。判断交付结果时应同时查看 `status`、`winner` 和 `consumed`。

[查看两张模板的节点与循环](implementation.md#内置模板) · [配置规则](../design/workflow-host.md#模板和策略如何对应)

## 工作流调试

**先判断图为什么停，再确认外部任务是否已经执行。** 正常使用和调试共用同一个 Workflow Host。当前模板只支持 `debug` 运行模式，`standard` 是部署策略。下图展示同一运行的几个常见处理分支。

![从 CLI 或 Inspector 读取检查点和回执。等待审批时核对审批 ID，执行中断时核对进程与回执，取消未确认时再次核验停写。](adf-debug.svg)

在[本机审批示例](../design/quickstart.md)的第 2 步结束后，在同一终端运行以下命令。Inspector 默认只读。要开放审批或取消，启动服务时按需增加 `--allow-decisions` 或 `--allow-cancel`。

```bash
node "$cli" status --data-dir "$state" --policy "$policy"
node "$cli" web --data-dir "$state" --policy "$policy"
```

| 观察到的现象 | 到哪里查 | 接下来做什么 |
|---|---|---|
| 已有两条完成回执，流程仍在等审批 | 图中断和 `approval` | `bug-triage` 即使用 Shell 也要审核诊断。Codex 的 `agent_execution` 另审每次调用。只对当前 `approval.id` 作决定 |
| `pending`，最近记录有 `not_confirmed` | `nextStage`（如有）、`executions` 与原宿主进程 | 若仍在执行，继续观察。确认原宿主退出后用 CLI `resume`。无法核实原尝试时停止，不另起目录重发 |
| 评测回执已提交，图仍在评测节点 | 图检查点和任务绑定 | 恢复会重新进入节点，用同一操作键核验并复用已完成的结果 |
| 已完成任务但没有合格胜者 | 评测报告、正确性门禁和主指标 | 区分候选不合格与验证器自身故障。任务完成只说明有执行结果 |
| 需要定位慢步骤 | [可选 OTel 时间线](../engineering/tracing.md) | 启用追踪后按运行目录的 `trace-id` 关联多次 CLI 调用。恢复、审批和验收仍以宿主记录为准 |

`decide` 记录决定后直接推进图，通常无须紧接着 `resume`。Inspector 没有任意节点重跑或改图功能。修改模板、策略或可执行文件后，要另开运行，并先确认旧运行的外部副作用。详见[回执状态表](implementation.md#如果任务已完成图还没写入检查点)。

## 经验积累

**让运行 B 复用运行 A 的验证结果。** 两次运行使用不同的运行目录，共享所有者授权的项目目录。以 `generator.memory.topics` 为例，项目库中的角色名是 `generate`。

![运行 A 经验证的结果写入本地项目库，运行 B 从项目库冻结角色快照，Codex 先看目录，再按需读取详情。](adf-memory.svg)

1. **写入。** [工作流操作层](../../packages/runtime/src/workflow/worker-operations.ts)核对报告和候选后，把反馈交给 [MemoryRun](../../packages/runtime/src/host/memory/run.ts)。[项目宿主](../../packages/runtime/src/host/project.ts)通过 [FeedbackLedger](../../packages/runtime/src/host/feedback/ledger.ts) 记录本地开发事实。明确的验证失败也有价值。基础设施错误、审批拒绝和留出结果不写入自动反馈。
2. **筛选。** 新运行根据工作流、角色、主题和额度选择记录。Hindsight 需要单独授权外发，返回的命中仍要核验本地来源。选定的目录与详情按角色冻结到运行 CAS，摘要写入清单。
3. **读取。** 审批者可以看到完整可查内容。Codex 启动时只注入动态目录，通过[只读工具](../../packages/runtime/src/host/memory/tool.ts)按 ID 查询详情。原有静态 `memories` 仍按全文注入。恢复沿用固定快照，不重新检索。

排查“这条经验到底用了吗”时，先看 `memory.roles` 确认是否入选，再看 `memoryActivity` 的会话、读取、拒绝和写入记录。活动记录可能缺失，读过一条经验也不能证明它改善了结果。若要验证因果效果，进入下一场景。

[配置 Memory](../design/workflow-memory.md#启用本地反馈) · [排查 Recall](../design/workflow-memory.md#排查记忆是否生效)

## RSI 验收与发布

**决定一份 Prompt 或 Skill 是否值得长期使用。** 这里以生成节点的 Skill 为例，基线使用该节点当前生效的资产。提案、评审、发布和回滚由受信 JS/TS 宿主调用。模板只能显式选用已发布版本。

![开发证据支持提案。独立留出任务在同一准备检查点分为基线与候选两臂，双方报告通过 EvalGate 后由所有者明确发布。](adf-rsi.svg)

| 阶段 | 模块协作 | 不能越过的边界 |
|---|---|---|
| 提名 | [ProjectRsi](../../packages/runtime/src/host/rsi/project.ts) 根据量化规则评估开发测量，也允许基于观察提出待验证假设 | 宿主提供候选文本。Hindsight 建议和开发成绩都不能代替留出结果 |
| 冻结 | [prepareCompilerHoldout](../../packages/runtime/src/workflow/compiler-holdout.ts) 准备独立输入与评测条件，`propose` 绑定原节点、变更和留出计划 | 开发与留出样本分离。若启用动态记忆，两侧必须使用同一只读快照 |
| 对照 | [编译器对照](../../packages/runtime/src/workflow/compiler-prompt-pair.ts)从共同起点进入独立线程，复用原图、执行器和评测器 | 一次只变更一份资产。留出原始报告留在评测宿主，不进入反思或开发反馈 |
| 评审 | [RSI 评审](../../packages/runtime/src/host/rsi/gate.ts)复核证据与计划，[EvalGate](../../packages/experiment/src/gate.ts)核对硬门禁、改善幅度和限制 | 所有对照通过才返回 `requires_owner_review`，任一对照不通过则返回 `reject`。证据绑定错误时拒绝处理 |
| 生效 | 宿主认证所有者并取得对本次评审的批准后调用 `publish`，新运行在原始节点指定 `release`，宿主用 `resolve` 解析并重新授权 | 发布不会自动切换默认配置。`rollback` 产生新的固定摘要，已有运行按原清单恢复 |

[受信宿主调用示例](../design/workflow-rsi.md#编译优化的最小接入) · [版本发布与撤销](../design/workflow-rsi.md#发布固定和撤销) · [模板选用版本](../design/workflow-host.md#选用已发布的-prompt-和-skill)
