# ADF 架构设计 · 从受控执行到可验证的跨运行改进

以 **C++ 算子 Kernel 优化**为例：我们让 Agent 优化一段直方图统计算子。第一版通过了全部数值等价测试，加速比达到 1.2×；第二版跑出了 1.5×，却在大量元素集中落入热点桶时算错了结果。任何工程团队都会交付第一版。但如果把这类优化任务交给 Agent 批量跑上一百次，**谁来保证每次都按同样严格的标准授权、隔离、评测与选优？**

更进一步，跑完几十次算子优化后，团队还会面对第二个问题：**上次在热点直方图上奏效的做法，下次还要沿用吗？** 如果只是把零散成功案例直接写死进系统 Prompt 或 Skill，很可能换一类输入分布就带来严重退化。

ADF（Agent Driver Framework）正是围绕这两个问题设计的。它把单次任务中**必须确定**的流程控制、权限隔离、崩溃恢复与可复核评测交给框架，同时通过受控的 Memory 与 RSI（基于历史实测改进 Prompt/Skill 的机制），让跨运行经验能够被安全复用、独立验证并随时回滚。

## 设计思路与框架边界

### 逐步下沉（Lowering）：把确定性交给框架，把探索空间留给 Agent

工程任务的推进方式大致分为三类：

- **自由交互（人主导）**：灵活，但过程难以复现和审计；
- **Goal（Agent 主导）**：由 Agent 自主拆解步骤，适合开放式探索，但边界与成本难控；
- **Workflow（流程主导）**：把模糊的自然语言计划逐步下沉（Lowering）成显式流程图和可执行脚本，用结构化步骤换取确定性。

面对算子 Kernel 优化这类搜索空间很大的任务（SIMD 向量化、多组计数器、循环展开、访存重排），ADF 的核心思路是**正面给启发、反向设底线、确定逻辑写进代码**：

1. **探索空间留在节点内**：单步代码生成交给节点内的 Agent（如 Codex）自由发挥，通过 Prompt、Skill 和按需调取的 Memory 提供启发式建议，而不是把实现手法写死；
2. **硬性底线由框架守住**：节点授权、OS 沙箱隔离、每次调用前审批（或宿主登记的自动授权范围）、正确性校验、轮数上限和独立测试集验收全部由框架强制把关，任何一步不达标即拦截；
3. **确定性步骤固化为图和脚本**：怎么选优、失败后是否重试、退出码如何分流、验证器怎么跑，统一写进 LangGraph 流程图和受信脚本，不交给模型临场决定。

### 生产自动化必须由框架承担的五件事

针对生产自动化场景，ADF 收敛出五个由框架负责的核心职责：

| 生产诉求 | ADF 的做法 | 对应核心模块 |
|---|---|---|
| **流程编排与门禁** | 采用原生 LangGraph `StateGraph` 作为**唯一流程调度器**，不为同一流程维护第二套 YAML/IR 或第二个调度器 | [内置工作流](implementation.md#内置模板) · [graph-session](../../packages/runtime/src/host/graph-session.ts) · `graph.sqlite` |
| **安全隔离与权限控制** | 宿主按节点内容摘要授权，每次调用 Agent 前汇总待跑内容并核对审批或授权范围；Agent 与待测代码分别运行在真实 OS 沙箱内 | [HostPolicy](../../packages/runtime/src/policy.ts) · [Compiler](../../packages/runtime/src/compiler.ts) · [OS 隔离](../engineering/linux-isolation-acceptance.md) |
| **经验与能力资产管理** | 把高频更新的历史经验（Memory）与低频稳定的指导资产（Prompt / Skill）分开管理，支持按需加载，避免上下文膨胀 | [MemoryHost](../../packages/runtime/src/host/project.ts) · [ProjectRsi](../../packages/runtime/src/host/rsi/project.ts) |
| **内外通信边界（A2X）** | 外部系统经 `adf.rpc/v1` stdio 协议调用宿主。宿主经版本化插件调用 Shell、Codex、AGY 和评测器。Codex 可经本机只读 MCP 读取历史经验 | [protocol](../../packages/protocol/src/index.ts) · [plugin-sdk](../../packages/plugin-sdk/src/types.ts) · [Recall MCP](../../packages/runtime/src/host/memory/tool.ts) |
| **可观测与 RSI 底座** | 输入、环境与经验快照用 SHA-256 固定。[Run Archive](../design/run-archive.md) 与回执和 CAS 支撑恢复、工作台和验收。授权后按尝试读取 [ATIF 2.0 交互轨迹](../design/agent-trajectories.md)。[OpenTelemetry](../engineering/tracing.md) 用于可选实时观测 | [kernel](../../packages/kernel/src/digest.ts) · [receipts.sqlite](../../packages/runtime/src/storage/receipt-store.ts) · [EvalGate](../../packages/experiment/src/gate.ts) |

### 框架层如何看待 Multi-Agent

ADF 目前在框架层**不内置多 Agent 之间的自由点对点（P2P）通信**。一方面，主流编码 Agent（如 Codex）自身在单节点授权范围内已经支持自主拆解和子任务协作；另一方面，生产流水线首要保证的是任务状态机的确定性、可审计与可恢复。

当业务确实需要在多个工作流之间动态选路、按需返工或切换策略时（例如先做算子性能分析，再动态决定改源码还是调编译参数），ADF 把这部分灵活性放在工作流外层的受控编排者——即规划中的 **[Goal 与 HyperAgent](implementation.md#goal-与-hyperagent)**：编排者只能在宿主固定的预算和已登记的工作流目录内做选择，不能绕过宿主直接启进程或动态执行未经审核的新图。

## 五层分层架构

ADF 纵向分为五层：前两层负责接入和宿主管控，后三层拆为左侧的**单次运行必选主链路**与右侧的**跨运行记忆与 RSI 可选服务**；底部列出可选的旁路追踪和四个被上方各层引用的基础契约包。

![ADF 分层系统架构图。纵向分为接入、宿主管控、编排与资产、执行与验收、持久化五层；02 层说明内置宿主 Workflow Host 建在宿主基础库 @adf/runtime/host 之上；03–05 层分为左侧单次运行主链路与右侧可选项目服务；底部标明旁路 OpenTelemetry 追踪及四个基础契约包分别被哪一层引用。](adf-system.svg)

*图 1 · 只走蓝色主链路就能完成单次工作流，无需开启历史记忆或 A/B 对照；绿色区域按需启用，虚线表示可选协作。*

### 逐层职责与关键关系

1. **01 接入层（Interfaces）**：命令行（CLI）与 Python 客户端（经 stdio RPC）用来提交和推进任务；[Web 工作台 / Inspector](../design/workflow-host.md#本机工作台)在本机浏览器查看单次或跨任务运行、成果分析、运行关系图和版本记录，默认只读，按需通过独立开关开放审批、启动、分支探索、建议、经验纠正或 RSI 验证发布；JS/TS 嵌入程序可在自有代码里直接调用 ADF 的进程内接口。
2. **02 宿主管控层（Host）**：重点区分图中的上下两块——
   - **`@adf/runtime/host` 是宿主基础库（SDK）**：打包了策略加载、权限校验、图会话入口（`advanceGraph`）、`RunArchive`、执行器创建、内置图工厂以及 Memory/RSI 接口，本身不是独立运行的程序；
   - **`Workflow Host`（位于 `@adf/cli`）是基于该基础库搭好的官方内置宿主**：负责读 YAML 模板、管理 stdio 的 `profile` 登记、多任务工作区、历史分支探索与审批取消，供 CLI / Python / 浏览器工作台开箱即用；
   - 自有 JS/TS 入口可[登记外部 StateGraph](../design/workflow-host.md#登记本机适配器)，复用 CLI、Python、工作台、审批和回执。工作流包负责业务路由和结果核验，宿主负责版本绑定、执行授权和交付物核对。
   - 需要对接新执行后端或定制宿主时，可直接调用 `@adf/runtime/host` 组装自己的受信宿主。
   - 无论哪种方式，核心原则不变：**调用方只能选任务或已登记的 profile，宿主决定权限**——客户端无权指定任意可执行文件、凭据、记忆目录或放宽隔离。
3. **03 编排与资产层（Workflow & Assets）**：左侧 LangGraph `StateGraph` 负责条件分支、轮次上限、审批暂停以及从已完成轮次发起的[历史探索分支](../design/workflow-host.md#历史探索)（`artifact` / `state` 模式），操作层负责衔接输入输出、生成去重编号并核对产物来源；右侧 `Memory` 和 `ProjectRsi` 负责冻结历史经验快照、筛选有效做法并管理资产的 `stable` 稳定指向、历史版本与撤销。
4. **04 执行与验收层（Execution & Eval）**：`TaskWorker` 在启动进程前核对授权与待跑内容摘要，本机后端监管进程并调用 `Shell`、`Codex`、`AGY` 或评测器插件。**Agent 与待测候选代码分别运行在独立的 OS 沙箱中**（Linux 为 Bubblewrap 与 Bubblewrap + Landlock，macOS 为 Seatbelt）。开启记忆时，Codex 通过**本机只读 MCP** 按编号调取详情或获授权的归档原件。右侧 A/B 对照直接复用左侧同套图与隔离评测器，支持数值型 `EvalGate` 与工作流自定义验收规则。
5. **05 持久化与旁路追踪（Storage & Telemetry）**：每次运行独占一个私有目录，保存运行清单、流程图断点、执行回执与按内容哈希存放的原始产物（CAS），并由 [Run Archive](../design/run-archive.md) 统一关联输入、输出、逐轮验证与可见活动；项目库 `memory.sqlite` 跨运行保存开发评测事实、快照记录与版本演进日志（可选接入 Hindsight 辅助检索，召回结果仍须核对本地来源）。可选的 OpenTelemetry 通过 `adf.run.correlation_id` 串联耗时轨迹，丢采样不影响恢复或验收。

### 底部四个基础契约包与上方各层的关系

底部的四个包都是**纯库（不独立启动进程）**，按职责分别被上方不同层引用：

- **[`@adf/kernel`](../../packages/kernel/package.json)（01–05 全层共用）**：定义核心数据结构与规范化 SHA-256 哈希计算，刻意保持**零外部运行时依赖**（不用 `node:*`、系统时钟或随机数），保证同一份内容在任何宿主或离线复核时算出完全一致的摘要；
- **[`@adf/protocol`](../../packages/protocol/package.json)（用于 01 接入 ↔ 02 宿主）**：定义 CLI/Python 客户端与宿主之间通过 stdio 通信的 RPC 消息格式、校验和错误码；
- **[`@adf/plugin-sdk`](../../packages/plugin-sdk/package.json)（用于 04 执行层）**：定义 `Runner`、评测器插件和宿主执行能力的统一接口；
- **[`@adf/experiment`](../../packages/experiment/package.json)（用于 04 验收层）**：定义评测报告的来源校验逻辑、实验计划冻结结构以及 `EvalGate` 裁决规则。

## 正常运行时，如何选出可信的算子代码

回到直方图算子 Kernel 优化（`compiler-opt` 模板；想直接运行可参考[本机自主运行示例](../../examples/autonomous-runs/README.md)与[原生 C++ 算子优化示例](../../examples/native-compiler/README.md)）。宿主冻结原始算子代码、评测规格（`EvalSpec`，含编译器、输入集、正确性参考与计时方式）和最大轮数，给 Agent 两轮优化机会，约定先过数值等价检查，再按 `speedup` 选优。

这里把两种决策彻底分开：**Agent 决定怎么改代码，流程图决定哪份代码有资格交付**。

![单次算子 Kernel 优化调用时序。调用方提交模板后，Workflow Host 启动流程图，每轮经 TaskWorker 分别在 Agent 沙箱生成代码、在 Candidate 沙箱评测，选优后输出最终胜出代码。](adf-run.svg)

*图 2 · 每轮迭代包含“生成”和“评测”两次往返：先拿到候选代码，再拿到绑定这份代码来源的评测报告。*

- **生成前的授权核验。** `Compiler` 把节点配置、冻结输入、工具链版本和提示词编译成执行信封（`CompiledEnvelope`）。Codex 和 AGY 分别核对逐次审批或预授权范围。AGY [单次浏览器登录](../design/agent-trajectories.md#一次浏览器登录)始终需要逐次审批。获批后，`TaskWorker` 在启动前重新编译并核对摘要，内容有变即阻止执行。
- **Codex 的可选输入与反馈。** `inline: true` 允许只读输入与结构化输出。`archiveSession: true` 只保留公开活动摘要，与完整开发轨迹互斥。通过 `workflow.suggest` 注入的[人工建议](../design/workflow-host.md#向运行中的-agent-提供建议)由宿主在回执事务内固定到下一轮输入。
- **生成后（沙箱评测与防张冠李戴）**：候选代码被送进 Candidate 沙箱编译，执行数值等价校验和性能计时。产出的 `EvaluationReport` 绑定候选代码哈希、生成记录、评测记录与 `EvalSpec`。流程核对报告确实对应这份候选后才采纳指标，避免把第 1 版的正确性误拼到第 2 版的速度上。

| 轮次 | 数值等价检查（硬性门槛） | 实测 `speedup` | 流程的决定 |
|---|---|---|---|
| 第 1 轮 | 通过 | 1.2× | 记为当前最优（`winner`），供下一轮参考 |
| 第 2 轮 | 热点桶分布算错 | 1.5× | 直接淘汰，继续保留第 1 版 |

两轮用完后，流程经末尾的 `consume` 节点将第 1 版代码输出为最终交付产物并核对哈希，结束原因记为 `budget_exhausted`（此时交付代码依然有效）。ADF 严格区分**任务跑完没有、候选合不合格、流程为何停止**三件事，避免把“执行结束”误当成“优化达标”。

如果需要在同一套工作流上并行跑多个算子输入，或在某轮结果基础上继续探索不同方向，可以通过[动态任务绑定（`adf.task/v1`）](../design/workflow-host.md#按任务绑定输入)提交不同输入与预算，并在已完成轮次上发起[历史探索分支（`workflow.fork`）](../design/workflow-host.md#历史探索)：`artifact` 模式把该轮候选作为新起点换配置重跑，`state` 模式继承当轮选优后的基线与历史最佳继续迭代。

## 调试、审批与崩溃恢复

假设第 2 轮算子评测刚写完结果，宿主却在 LangGraph 保存下一步断点前崩溃退出。重启后，流程图断点仍停在 `evaluate`。如果只看流程位置就直接重跑，既浪费算力，对接外部系统时还可能重复产生副作用。

ADF 把恢复所需的记录拆成三块，各司其职：

- **流程图断点（`graph.sqlite`）**：记录“接下来该进哪个节点，当前是否停在人工审批”；
- **执行回执与审批（`receipts.sqlite`）**：记录“某一步是否已经真实跑过、成功还是失败、审批决定是什么”；
- **按内容哈希存放的原始文件（`blobs/sha256/`，即 CAS）**：保存原始代码、候选产物和评测报告，恢复时按哈希读回并防篡改，并由 [Run Archive](../design/run-archive.md) 提供按运行/轮次向原件回查的统一只读投影。

![工作流调试与恢复决策流。通过 CLI 或 Inspector 读取断点、回执和 CAS，按等待审批、执行中断与取消待确认三条路径处理。](adf-debug.svg)

*图 3 · 状态为 `pending` 时先确认原宿主进程已退出，避免两个进程同时推进同一个运行目录。*

恢复到第 2 轮 `evaluate` 时，系统用同一套**步骤去重编号（`operationKey`，由运行 ID、阶段和轮次组成）**查回执库：

1. 若回执已是 `completed`，`TaskWorker` 核对清单、输入、待跑内容摘要和报告来源，直接复用原评测报告，不重新拉起编译器；
2. 若状态是 `not_confirmed` 或 `needs_recovery`，说明结果尚不确定，系统暂停推进等待人工核实，绝不盲目重跑；
3. 需要中途取消时，宿主先持久化取消标记以拦住新任务和迟到提交，只有确认进程组彻底退出、不再写文件后才标记 `cancelled`，否则保持 `cancel_needs_recovery` 供再次核验。

CLI、Python stdio 和浏览器里的工作台 / Inspector 读取的是同一份宿主记录，因此看到的是同一项审批和同一组回执；工作台关闭也不影响外部进程继续执行。要排查哪一轮生成或评测最耗时，可开启旁路 [OpenTelemetry 追踪](../engineering/tracing.md)；至于能不能续跑，始终只以断点、回执和 CAS 为准。

## Memory 与 Skill：高频经验如何与稳定能力配合

第 2 版算子虽然淘汰了，但它留下的“热点桶输入下某类改法易错”或“ARM64 上 `explicit-neon` / `multi-bank-counters` 带来明确加速”都是有价值的开发记录。ADF 将跨运行知识清晰分成两类：

| 维度 | Memory（动态历史经验） | Skill / Prompt（稳定能力与指导规范） |
|---|---|---|
| **存什么** | 已验证的开发测量结果、失败教训、策略命中标签与人工纠正 | 可复用的任务指南、启发规则与注意事项（`SKILL.md` + `references/`） |
| **更新频率** | 较高：每次开发验证后可自动记入，支持人工纠正或撤回 | 较低：须经独立测试集对照验收和负责人审批发布，支持 `stable` 稳定指向或指定版本 |
| **怎么用** | 运行启动时按角色冻结快照，**模型先看目录，需要时按编号调取详情或归档原件** | 随节点配置或 `release` / `stable` 解析加载，审批时完整展示并固定进待跑摘要 |
| **相互关系** | **供节点内的 Agent 按需参考**；反复验证有效后可向上提名升级 | **把稳定经验沉淀成长期规范**；禁止未经独立验收直接改写 |

![运行 A 的评测结果经操作层核对后写入项目库，运行 B 启动时按角色冻结快照到 CAS，审批看全文，Codex 先看目录再经本机只读 MCP 按编号调取详情或归档原件。](adf-memory.svg)

*图 4 · 运行 A 和运行 B 各用各的运行目录，共享宿主授权的项目库。运行 B 启动时就锁定了本次能看到的经验范围。*

这套机制守住三条清晰边界：

1. **事实和模型推测分开**：自动反馈只记录宿主核对过的实测事实（包括由受信验证器在 Candidate 沙箱里检测出的 `adf.strategy.<name>` 代码特征标签），不把原始日志、候选源码、Agent 自述或独立测试集结果混进来。若开启可选的 Hindsight 做语义检索或归纳，每条归纳必须能映射回本地有效且未撤回的记录，且模型文字始终标为“建议”。
2. **启动冻结快照，避免漂移和上下文爆炸**：新运行启动时按项目、流程、角色、主题和字节上限筛选记录，把目录和全部可查详情（以及按工作流授权的少量[归档原件](../design/workflow-memory.md#按需查阅归档原件)）冻结到本次 CAS，摘要写进清单。审批人可以看到完整内容，工作台在开启 `--allow-memory` / `--allow-feedback` 后也可按轮追溯、纠正或撤回；Codex 启动时只拿到紧凑目录，需要详情时调用本机只读 MCP 工具 `recall({"id": "M1"})`。中断恢复沿用同一份快照，不重新查库。
3. **读过经验不代表一定有效**：系统分别记录“哪些经验进了目录”“Agent 有没有真去调取详情”“本轮跑得怎么样”。即使 Agent 读了某条经验且本次恰好变快，也不能就此断定它普遍有效——这需要交给 RSI 做对照验证。

## RSI 闭环：如何验证一条经验值得升级为稳定资产

在 ADF 中，**RSI（Recursive Self-Improvement）**解决的是“把反复有效的开发经验升级成长期复用的 Prompt 或 Skill”。前面单次运行比较的是**两份算子代码**，RSI 比较的是**两种让 Agent 写代码的方法**。

### 四步闭环与版本演进日志

![基于开发记录或外部优化器提出单份 Prompt/Skill 改动，在独立测试集上做旧版与新版对照，经 EvalGate 或工作流验收规则校验后由负责人审批发布。](adf-rsi.svg)

*图 5 · 旧版本和新候选版本从同一起点出发，固定输入、评测器、环境与只读记忆快照，只改变待验证的一份 Prompt 或 Skill。*

1. **执行**：日常开发运行产出带回执与策略标签的评测事实，存入项目库 `memory.sqlite`。
2. **提案**：支持两种来源——
   - **项目内自动筛选**：受信宿主调用 [`ProjectRsi.assess`](../../packages/runtime/src/host/rsi/project.ts)，按量化规则从多个任务、多份候选中筛出稳定有效的策略记录（或基于人工观察提出待验证假设），再由 `propose` 锁定提案；
   - **外接自动优化器**：例如仓库自带的 [GEPA 编译器 Prompt 基准](../../benchmarks/gepa-compiler-prompt/README.md)，外部优化器在开发集上迭代反思并提出候选 Prompt，但**优化器自己不拍板上线**，仍交给 ADF 受信宿主做独立验收。
3. **独立验证**：宿主提前锁定环境配置 `controlsDigest`（工具链、可执行文件、策略、资源条件）、独立测试集（留出集）计划，以及共享只读 Memory 快照（如启用）。旧版本（`baseline`）与新候选版本（`proposed`）从同一起点各自完成生成与沙箱评测，交由 [`EvalGate`](../../packages/experiment/src/gate.ts) 或[工作流自定义验收规则](../design/workflow-rsi.md#由工作流定义验收规则)（`rsi.registerRule`，例如缺陷修复场景允许基线失败并验证新版本修复通过）裁决。
4. **发布、回滚与撤销**：只有全部对照通过，`review` 才返回待负责人审核；负责人可通过嵌入式 SDK 或显式授权的本机工作台（`--allow-rsi` / `--allow-validate` / `--allow-publish`）审批 `publish`，全过程记入项目库的版本演进日志。新运行可选择跟随**稳定指向 `stable`** 或固定历史版本号，并重新走授权审批；`rollback` 生成指回旧版的新记录，`revoke` 永久撤销问题版本，均不影响正在运行中的任务。

### 归因可控、防刷分与反过拟合的工程防线

- **控制单次改动量**：每次 RSI 提案严格只允许修改**一个节点的 Prompt 或一份 Skill**（一次验证一个假设），确保涨跌原因说得清；工作流拓扑改动不在自动发布范围内。
- **指标分层，防止刷分**：数值型 `EvalGate` 按固定顺序把关——正确性校验（一票否决）→ 业务主指标（如 `speedup` 至少提升指定幅度）→ 质量下限与成本上限（`limits`）；自定义规则同样无法绕过提案侧硬校验。耗时、Recall 次数、重试轮次等过程数据只用来排查问题，不直接拿来给候选打分。
- **开发集与测试集硬隔离**：独立测试集的输入和评测脚本严禁与开发记录重叠；测试集原始报告留在评测宿主内，**严禁送进反思或开发反馈**。
- **仓库里的真实反例（为什么不能省掉独立对照）**：在 [ARM64 直方图稳定资产验收实验](../../benchmarks/memory-hindsight/README.md#稳定资产验收) 中，多组计数器策略（`multi-bank-counters`）在开发集 16–128 桶热点直方图上拿到了 `1.53×–3.05×` 的中位加速（24/24 全通过），完全达到开发提名线；但把它写成静态 Prompt 或 Skill 后，拿到 3 个未见过的独立算子任务（24 桶区间计数、96 桶加权编码、8,192 桶短输入）上对照，目标任务反而退化了 `25%–37%`，最终被 `EvalGate` 拦下没有发布。这直观说明：**开发集高分不等于能泛化；搜索空间大的优化任务适合给启发式提示，不能写死成死板规则，更不能跳过独立对照直接上线**。

### 外部图和跨运行证据

注册的 StateGraph 可通过同一个操作端口绑定角色 Memory，在图结束时选择已提交的开发候选与验证回执。工作流宿主校验输入谱系，项目账本按尝试去重。开发视图只使用有效开发记录，所有者另从同一个 SQLite 读取完整的 RSI 时间线。原始轨迹由对应运行保管。见[接入方法](../design/workflow-host.md#外部图的开发反馈)和[历史查询](../design/workflow-rsi.md)。

## 扩展与演进边界

换一个截然不同的场景——例如缺陷修复（`bug-triage`：复现 → 诊断 → 人工审核 → 修复与验证循环）——流程图和验证退出码语义完全不同，却可以原封不动复用同一套策略授权、待跑内容摘要核对、OS 沙箱、回执恢复、CAS 和项目库。差异集中在**四个明确扩展点**（[详见实现参考](implementation.md#四个扩展维度)）：

1. **Workflow**：用原生 `StateGraph` 写新流程图与操作映射；
2. **Runner**：按 `id@version` 实现插件并通过宿主单独准入（`codex@1` 与 `agy@1` 独立授权，按需提供 [ATIF 2.0 开发轨迹](../design/agent-trajectories.md)）；
3. **Execution Backend**：实现后端接口对接远程机器或设备队列（当前内置宿主只支持本机进程监管，远程调度仍在规划中）；
4. **Evaluation**：接入新的受控评测器、数值型 `EvalGate` 或工作流验收规则。

往上走一步，[Goal 与 HyperAgent](implementation.md#goal-与-hyperagent) 规划了从单工作流内按实测切换策略（Phase 5A），到跨工作流受控编排（Phase 5B），再到经审核与对照后沉淀新工作流的渐进路线——每一步都要求在相同预算和真实故障恢复下证明相对固定流程的净收益，不为了复杂而复杂。

---

[常见场景与模块协作](scenarios.md) · [包依赖与源码导航](implementation.md#模块依赖) · [四个扩展维度](implementation.md#四个扩展维度) · [演进规划：Goal 与 HyperAgent](implementation.md#goal-与-hyperagent) · [运行本机审批示例](../design/quickstart.md)
