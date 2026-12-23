# ADF 场景速查 · 各使用场景下的模块协作与排查

[架构设计总览](overview.md) · [模块激活矩阵](#跨场景模块激活矩阵) · [正常运行](#正常运行) · [工作流调试](#工作流调试) · [经验积累](#经验积累) · [RSI 验收与发布](#rsi-验收与发布) · [外部接入与嵌入](#外部接入与嵌入)

这份速查手册按常见工程场景拆解各模块的调用顺序、数据边界、排查依据与源码入口。动手体验审批与恢复前，可先跑一遍[本机审批示例](../design/quickstart.md)。

## 跨场景模块激活矩阵

不同场景复用同一套底座，只启用各自需要的模块和存储（`●` 必需，`○` 按需可选，`—` 不涉及）：

| 常见场景 | 接入方式 | 宿主管控 | LangGraph 图 | TaskWorker + OS 沙箱 | 运行目录（断点 / 回执 / CAS） | Memory（项目库 + 只读 MCP） | RSI + EvalGate | OTel 旁路 |
|---|---|---|---|---|---|---|---|---|
| **1. 正常运行（单次算子优化）** | CLI / stdio | 内置宿主 `Workflow Host` | ● | ● | ● | — | — | ○ |
| **2. 审批、调试与崩溃恢复** | CLI / Inspector | 内置宿主 `Workflow Host` | ●（读取/续跑） | ●（核对或续跑） | ● | ○（沿用原快照） | — | ○ |
| **3. 跨运行经验积累（Memory）** | CLI / stdio / 嵌入 | 宿主 + `MemoryHost` | ● | ●（+ 只读 MCP） | ● | ● | — | ○ |
| **4. RSI 资产验收与发布** | JS/TS 嵌入宿主 | 宿主基础库 `@adf/runtime/host` | ●（A/B 对照） | ●（沙箱评测） | ●（旧版/新版独立） | ○（同快照只读） | ● | ○ |
| **5. 外部系统接入（A2X）** | Python stdio / 嵌入 | `serve-stdio` / 宿主基础库 | ● | ● | ●（+ `stdio-receipts`） | ○ | ○（仅嵌入） | ○ |

## 正常运行

**目标是拿到本次算子 Kernel 优化的最优合格代码。** 使用 `compiler-opt` 时，不需要开启 Memory、配置 A/B 对照或准备独立测试集。下图按时间从上往下读，重点展示一轮“代码生成 → 沙箱评测”。

![调用方提交模板，Workflow Host 启动流程图，每轮经 TaskWorker 分别在 Agent 沙箱生成代码、在 Candidate 沙箱评测，选优后输出最终胜出代码。](adf-run.svg)

| 模块交互 | 传递什么 | 接收方做什么 |
|---|---|---|
| CLI / Python → [Workflow Host](../../packages/cli/src/workflow-host.ts) | CLI 传模板与策略路径；Python 经 stdio 传已登记的 `profile` 和幂等键 | 读取输入与轮数上限，按 [HostPolicy](../../packages/runtime/src/policy.ts) 核对节点摘要，把原始算子代码和运行清单固定到私有目录 |
| [流程图](../../packages/runtime/src/workflow/compiler-opt.ts) → [操作层](../../packages/runtime/src/workflow/worker-operations.ts) | 原始代码、当前最优代码、步骤去重编号（运行 ID + 阶段 + 轮次） | 解析产物引用，组装待跑节点与输入；若用 Codex，先暂停流程展示提示词、权限与摘要，等人工审批 |
| [TaskWorker](../../packages/runtime/src/worker/task-worker.ts) → [本机后端](../../packages/runtime/src/worker/local-backend.ts) | 运行身份、去重编号与待执行内容摘要（信封） | 核对批准摘要是否一致，登记新任务或复用已有回执；本机后端在 OS 沙箱内拉起并监管 `Codex` 或评测器，完成后写回执 |
| 评测器 → 操作层 → 流程图 | 带来源绑定的 `EvaluationReport`、正确性结果与加速比 | 核对报告确实对应这份候选代码与固定评测规格；按“先过正确性，再按 `speedup` 严格更优”更新最优候选，最后经 `consume` 节点输出最终胜出代码 |

例如优化直方图算子时，第 1 轮通过数值等价且加速 `1.2×`，第 2 轮虽跑出 `1.5×` 但在热点桶分布上算错。若预算为两轮且未早停，流程最终仍输出第 1 轮代码，结束状态为 `budget_exhausted`。判断本次结果时应同时查看 `status`、`winner` 和 `consumed`（最终交付产物）。

[查看两张内置模板的节点与循环](implementation.md#内置模板) · [模板与策略配置规则](../design/workflow-host.md#模板和策略如何对应)

## 工作流调试

**先看流程为什么停，再查外部任务到底跑完没有。** 正常执行和调试共用同一个内置宿主 `Workflow Host` 与运行目录（当前模板使用 `standard` 部署与 `debug` 运行模式）。下图列出查看 `status` 后的三条处理分支。

![从 CLI 或 Inspector 读取断点、回执和 CAS。等待审批时核对审批 ID，执行中断时核对进程与回执，取消未确认时再次确认进程退出。](adf-debug.svg)

跑完[本机审批示例](../design/quickstart.md)第 2 步后，可在同一终端查看状态或启动本机浏览器 Inspector（默认只读；确需操作时再显式加 `--allow-decisions` 或 `--allow-cancel`）：

```bash
node "$cli" status --data-dir "$state" --policy "$policy"
node "$cli" web --data-dir "$state" --policy "$policy"
```

| 看到的现象 | 去哪里核查 | 接下来怎么做 |
|---|---|---|
| 已有完成回执，流程仍停在 `waiting_approval` | `graph.sqlite` 断点 + `receipts.sqlite` 审批项 | `bug-triage` 审核诊断，Codex 每次调用前审核提示词与权限；核对后仅对当前 `approval.id` 执行 `decide` |
| 状态为 `pending`，最近回执是 `not_confirmed` | `nextStage`、`executions` 与原宿主进程 | 先确认原宿主已退出，再用同一目录和策略执行 `resume`；若原任务结果仍无法证实，停下来核查，切勿换目录重发 |
| 评测回执已是 `completed`，流程还停在评测节点 | `graph.sqlite` 断点 + `receipts.sqlite` 去重编号 | `resume` 重新进入评测节点后，凭同一步骤去重编号核对清单、摘要和来源，直接复用既有报告，不重跑 |
| 任务都跑完了，但没有合格 `winner` | `EvaluationReport`、正确性结果与验证器退出码 | 区分“候选代码没过测试”和“验证脚本自身报错”；任务跑完不等于候选合格 |
| 需要排查哪一轮生成、审批或反思最慢 | [可选 OTel 时间线](../engineering/tracing.md) | 读运行目录内的 `trace-id`，按 `adf.run.correlation_id` 查跨次 CLI 调用链路；续跑与审批仍只以宿主库为准 |

`decide` 写完决定后会直接推进流程，通常不必再手动执行 `resume`。Inspector 不支持任意节点重跑或改图；修改模板、策略或程序绑定后要换全新运行目录，并先确认旧运行的外部影响。详见[回执状态处理表](implementation.md#如果任务已完成图还没写入检查点)。

## 经验积累

**让运行 B 在可控范围内参考运行 A 验证过的开发经验。** 两次运行各自用独立的运行目录，共享宿主策略授权的私有项目目录（`memory.sqlite`）。以 `compiler-opt` 的 `generator.memory.topics` 为例，项目库里的对应角色是 `generate`。

![运行 A 的评测结果经操作层核对后写入项目库，运行 B 启动时按角色冻结快照到 CAS，审批看全文，Codex 先看目录再经本机只读 MCP 按编号调取详情。](adf-memory.svg)

| 阶段 | 参与模块 | 关键规则 |
|---|---|---|
| **1. 记下事实** | [操作层](../../packages/runtime/src/workflow/worker-operations.ts) → [MemoryRun](../../packages/runtime/src/host/memory/run.ts) → [FeedbackLedger](../../packages/runtime/src/host/feedback/ledger.ts) | 核对报告来源后记入加速比、验证结果及受信验证器标出的 `adf.strategy.<name>`；报错、拒批、原始源码和独立测试集数据不记入 |
| **2. 筛选并冻结** | [MemoryHost](../../packages/runtime/src/host/project.ts)（可选 [Hindsight](../design/workflow-memory.md#可选-hindsight)）→ 运行 CAS 与 `workflow-manifest.json` | 新运行启动时按项目、流程、角色、主题和字节上限筛选；外部检索或归纳结果必须逐条核对本地有效来源；选中的目录和详情冻结到本次 CAS，摘要写入清单 |
| **3. 审批与按需调取** | 宿主审批视图 + [本机只读 MCP](../../packages/runtime/src/host/memory/tool.ts) → `Codex` 会话 | 审批人看到全部可查详情；Codex 启动只拿紧凑目录，会话内按编号调用只读 `recall({"id":"M1"})`，拒绝自由搜索或越界读取；每次读取写入 `memory-recall.jsonl` |
| **4. 恢复不变** | `MemoryRun` 只读已冻结快照 | 后续轮次、审批和崩溃恢复始终沿用同一份快照，不重新查库或请求远端 |

排查“历史经验到底起作用没有”要分三步看：先看 `status.memory.roles` 确认哪些条目进了目录，再看 `memoryActivity`（会话、读取、拒绝与反馈计数）确认 Agent 有没有真的去读；而**读过不等于有效**，要验证一条经验是否真的提升效果，须走下面的 RSI 对照验收。

[配置本地反馈与策略标签](../design/workflow-memory.md#启用本地反馈) · [排查记忆是否生效](../design/workflow-memory.md#排查记忆是否生效)

## RSI 验收与发布

**判断针对算子生成节点的某份 Prompt 或 Skill 改动值不值得正式发布。** 提案、评审、发布和回滚只能由受信 JS/TS 宿主调用 `@adf/runtime/host` 发起；YAML 模板、Web Inspector 和 stdio 客户端都没有发布权限，模板只能手动填写已发布的 `release` 版本号。

![基于开发记录或外部优化器提出单份 Prompt/Skill 改动，在独立测试集上做旧版与新版对照，经 EvalGate 校验后由负责人审批发布。](adf-rsi.svg)

RSI 验收统一承接两条提案入口，都必须过同一道独立测试集对照与发布审批：

- **路径 A · 项目内筛选沉淀**：基于 `memory.sqlite` 里的开发实测，用 [`ProjectRsi.assess`](../../packages/runtime/src/host/rsi/project.ts) 按量化规则筛出跨多任务稳定有效的做法（或按人工观察提出假设），再起草 Prompt/Skill 改动；
- **路径 B · 外部优化器搜索**：由外部优化器（如 [GEPA 编译器 Prompt 基准](../../benchmarks/gepa-compiler-prompt/README.md)）在开发集上反复反思并提出候选 Prompt，但优化器不参与验收，最终仍交由 ADF 受信宿主跑独立测试集对照。

| 阶段 | 参与模块 | 不能越过的红线 |
|---|---|---|
| **提名** | [ProjectRsi](../../packages/runtime/src/host/rsi/project.ts)（或外部优化器如 [GEPA](../../benchmarks/gepa-compiler-prompt/README.md)） | 只基于开发记录提出改动，每次只改一个节点的 Prompt 或一份 Skill；开发高分和 Hindsight 建议不能替代独立测试结果 |
| **冻结** | [prepareCompilerHoldout](../../packages/runtime/src/workflow/compiler-holdout.ts) → `ProjectRsi.propose` | 固定原节点、候选文本、环境配置 `controlsDigest` 与独立测试集计划；测试集严禁与开发记录重叠；若开记忆，旧版与新版共用同一只读快照 |
| **对照** | [compiler-prompt-pair](../../packages/runtime/src/workflow/compiler-prompt-pair.ts) → 复用 `StateGraph` + `TaskWorker` + OS 沙箱 | 旧版（`baseline`）与新版（`proposed`）从同一起点各自生成候选并在沙箱评测；测试集原始报告留在评测宿主，严禁回流反思或开发反馈 |
| **评审** | [RSI 评审](../../packages/runtime/src/host/rsi/gate.ts) + [EvalGate](../../packages/experiment/src/gate.ts) | 核对报告来源、同一起点和评测器一致；正确性、主指标提升幅度和质量/成本限制全部通过才进入待负责人审核，任一项不通过即拒绝 |
| **发布与回滚** | 宿主核实负责人身份 → `publish` / `rollback`；新运行通过 `resolve` 加载 | 发布只生成新的固定 `release` 版本号，不会自动切默认配置；新运行手动指定版本号并重新审批；回滚生成指回旧版的新版本号，正在运行的任务不受影响 |

[受信宿主最小接入示例](../design/workflow-rsi.md#编译优化的最小接入) · [发布固定与撤销](../design/workflow-rsi.md#发布固定和撤销) · [模板选用已发布资产](../design/workflow-host.md#选用已发布的-prompt-和-skill)

## 外部接入与嵌入

把 ADF 接入上层自动化平台、调度脚本或自定义宿主时，有三种方式，权限逐级放开：

| 接入方式 | 适合谁用 | 模块调用链 | 权限与边界 |
|---|---|---|---|
| **本机 CLI** | 开发者 / CI 脚本 | `packages/cli` → 内置宿主 `Workflow Host` → `StateGraph` → `TaskWorker` | 开箱即用，直接运行内置模板、查看状态、审批、恢复和取消 |
| **Python / 外部系统 stdio（A2X）** | 上层调度系统 / Python 工程 | [Python 客户端](../../clients/README.md) → [stdio RPC (`adf.rpc/v1`)](../../packages/cli/src/stdio.ts) → `profiles.json` + `stdio-receipts.sqlite` → `Workflow Host` | 客户端只能选宿主提前登记好的 `profile` 并带幂等键，无权指定任意程序、凭据或策略；响应丢失时用原幂等键对账 |
| **JS / TS 嵌入自有程序** | 自定义宿主 / RSI 控制器 / 基准框架 | 调用方 → 宿主基础库 [`@adf/runtime/host`](../../packages/runtime/src/host/index.ts) → 自定义图 / `MemoryHost` / `ProjectRsi` → `TaskWorker` | 跳过 CLI，直接组合自定义流程图、新后端与 RSI 提案/发布，同时由调用方自己承担授权校验、负责人认证和持久化责任 |
