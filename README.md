# ADF (Agent Driver Framework)

ADF 是一个本地优先、可编程、可调试的 **Agent 引擎**。它不是多 Agent 聊天编排库，也不是重型团队协作平台，而是面向 **模型适配、性能优化、自动化评测与 Prompt/Workflow 演化实验（如 GEPA）** 的本地驱动底座——让你可以通过 CLI、TypeScript/JavaScript 或 Python 薄客户端，以确定、可控、可复现的方式驱动 Coding Agent。

---

## 新流程：优先直接定义 LangGraph 图

**新建 JavaScript 工作流，优先用原生 `StateGraph` 定义、编译和执行。** ADF 不再要求新流程另写一份 YAML 或 `wf.ir/v1`。流程节点、条件路由、并行汇合和图检查点由 LangGraph 管理；任务回执、产物和独立验收沿用 ADF 的契约。

现有 YAML、CLI、Web Inspector 和旧运行的恢复路径保持不变。本分支的工单导入从 CLI 直接进入原生图。其他未迁移的流程继续显式使用原 YAML 或 RPC；不自动迁移旧流程，也不开放任意图代码或生产执行器。

## 为什么要写 ADF

在实际用 Agent 处理工程任务时，按「谁掌握主导权」大概可以分成三种常见推进方式：

- **自由交互**（人主导）：边聊边调，适合开放式探索；
- **Goal 驱动**（Agent 主导）：给清目标和约束，由 Agent 自主拆解与试错；
- **工作流**（流程主导）：由显式结构推进，按形式化程度不同，可以是自然语言 Plan、显式 TaskBoard / DAG，也可以是可执行的 Workflow IR 或程序脚本。

这三种方式并不是单向替代的演进阶梯，不同任务各有最合适的模式。但一旦涉及生产级自动化或高频复用的工程环节，**工作流的核心价值就体现在 Lowering 上**——把探索中验证有效的做法从抽象意图一步步压实，把固定、可确定的操作沉淀成脚本或程序，不断抬高系统的确定性。

对于搜索空间较大的任务（比如优化一段 C++ 算子或排查复杂 Bug），靠死板规则管不住，完全放任又容易跑偏。比较稳妥的思路是**正面给启发式引导**（Prompt、Skill 与按步骤注入的经验），**反向设坚决的硬约束**（沙箱边界、独立编译与正确性校验、人工卡口）——既给 Agent 留出探索空间，又兜住工程底线。

顺着这个思路往落地走，有五件事是光靠 Prompt 或裸调 Agent CLI 兜不住、必须由框架接管的：

1. **流程管控**：确定性的任务状态机、有界迭代与卡口门禁；
2. **资产统筹**：Prompt、Skill、Memory 的版本化管理与显式注入；
3. **安全防护**：隔离工作区、沙箱边界与宿主侧单向权限控制；
4. **外部交互（A2X）**：Agent 与现有编译器、评测器、业务系统的稳定通信；
5. **可观测与自我改进（RSI）底座**：事件级 Tracing、版本归因、离线 Replay 与受控对照。

ADF 就是围绕这五项硬诉求设计的，并且刻意去掉了服务端包袱：单机靠 SQLite + 本地内容寻址存储（CAS）落盘，核心调度内核零外部依赖，拉起一个常驻本地进程就能嵌进现有工具链。

---

## 核心设计

### 1. 三层单向解耦：纯函数内核 + 插件层 + 本地运行时

ADF 把「调度决策」和「外部世界」切得很干净：

- **Layer 1 · `@adf/kernel`（纯内核）与 `@adf/experiment`**：`@adf/kernel` 的 `dependencies` 为空，不碰文件、网络、系统时间、随机数，也不解释任意表达式；静态校验、状态推进（`advance`）、事件归约（`applyEvents`）、检查点分叉（`initFork`）和候选选优全是纯函数，只要有历史事件流就能离线重放出一模一样的结果。跨 Run 的 `EvolutionProposal` 与 `EvalGate` 契约则独立收敛在 `@adf/experiment` 中。
- **Layer 2 · `@adf/plugin-sdk` + 内置插件**：负责把节点配置和资产编译成实际下发的 `CompiledEnvelope`，并驱动具体执行器。目前已内置 `codex@1`、`agy@1`、`shell-exec@1`、`shell-evaluator@1`，以及进程内零子进程开销的 `builtin:router@1`。
- **Layer 3 · `@adf/runtime` + `@adf/protocol`（本地运行时与 A2X 协议）**：由 `Driver` 协调内核推进、SQLite 单写者短事务、CAS 不可变存储、每轮干净工作目录与进程组停写，对外暴露基于 stdio 的 JSON-RPC 2.0 协议（`adf.rpc/v1`），并附带零第三方依赖的 **Python** 薄客户端。

```mermaid
flowchart TB
    subgraph Entry["A2X 外部实验与人机入口"]
        Host["外部实验程序 / 优化器\nPython 薄客户端 · GEPA 等"]
        CLI["adf CLI\nYAML 模板 · 人类可读摘要"]
        Web["本地 Web Inspector (127.0.0.1)\n零构建原生 HTML/ESM · 观测与轻量控制"]
    end

    subgraph L3["Local Runtime (@adf/runtime · @adf/protocol)"]
        RPC["adf.rpc/v1 (stdio NDJSON · 幂等键 · eventSeq 补读 · CAS Spill)"]
        Driver["Local Driver 协调器\nSQLite 单写者短事务 · CAS 内容库 · Git 快照 Ref"]
        Sup["隔离执行监管器\n干净工作目录 · 进程组停写 · 重启恢复"]
    end

    subgraph L2["Plugins (@adf/plugin-sdk)"]
        Agent["Coding Agent: codex@1 · agy@1"]
        Eval["确定性脚本/评测: shell-exec@1 · shell-evaluator@1"]
        Router["进程内纯数据路由: builtin:router@1"]
    end

    subgraph L1["Pure Kernel & Experiment Contracts (@adf/kernel · @adf/experiment)"]
        Val["DAG 静态校验与数据流分析"]
        Eng["确定性状态机 (advance / applyEvents / initFork)"]
        Opt["LoopNode 迭代帧 · Incumbent 选优 · Trajectory / EvalGate 契约"]
    end

    Host --> RPC
    CLI --> RPC
    Web --> RPC
    RPC --> Driver
    Driver --> L1
    Driver --> Sup
    Driver --> Router
    Sup --> Agent
    Sup --> Eval
    L2 -.->|"编译信封与结果遵循内核契约"| L1
```

### 2. 无回边 DAG + 4 种正交节点，同时承接「寻优」和「Workflow」

很多图编排框架允许随意拉回边，流程一复杂，上轮留下的脏文件和上下文很快就会串味，也很难推理和调试。

ADF 规定每张 `GraphDef` 都是无环 DAG，只用 4 种原语组合控制流：

- **`exec`**：执行单步——既可以是探索性的 Coding Agent，也可以是 Lowering 之后沉淀下来的确定性编译/评测脚本或 `builtin:router`。
- **`gate`**：人工卡口。进入时冻结当前输入并暂停，等你查看后决定放行（`pass`）或驳回（`reject`）。
- **`call`**：复用子图（按 `graphDigest` 静态去重，禁止递归，嵌套深度 ≤ 3）。
- **`loop`**：所有需要反复尝试的过程都收进有界 `LoopNode`。每轮都会拿到全新的 `iterationFrameId` 和干净工作目录，彻底隔离上轮残留。

借助 `LoopNode`，**结构化流程与目标寻优可以直接组合**：Workflow 里可以嵌 `LoopNode` 做局部寻优或修复，整条 Workflow 也可以作为 `LoopNode` 的循环体按同一评测口径反复迭代。具体由两种内置归约策略覆盖：

- **目标导向寻优（`best_evaluated`）**：每轮候选都必须过独立硬验证（`hardGatePassed === true`），且在同一评测口径下严格优于当前最优时，才会刷新 `Incumbent`。下面就是编译器寻优标杆（标杆 A）的真实走法——即便第 2 轮变慢、第 4 轮把代码改到编译报错，也不会污染第 3 轮拿到的 `C3`：

```mermaid
flowchart LR
    Init["冻结基线 IR + 评测口径\nBaseline · evalSpecDigest"] --> R1

    subgraph Loop["LoopNode (maxIterations = 4, best_evaluated)"]
        direction LR
        R1["第 1 轮 · C1\n硬校验通过 · 1.10x\nIncumbent = C1"]
        R2["第 2 轮 · C2\n硬校验通过 · 0.95x (退化)\n保留 C1"]
        R3["第 3 轮 · C3\n硬校验通过 · 1.35x (新高)\nIncumbent = C3"]
        R4["第 4 轮 · C4\n编译失败 · hardGatePassed=false\n无分数 · 保留 C3"]
        R1 --> R2 --> R3 --> R4
    end

    R4 --> Out["预算耗尽正常收尾\n交付 C3 原始 ArtifactRef 与评测报告\n清理工作区、重启进程后仍可按 digest 取回复验"]
```

- **结构化研发流（`last_or_early_exit`）**：适合「复现 → 诊断 → 人工确认 → 修复验证」这类日常工作流，验证通过就早停；中途发现思路偏了，也能通过 `abort_iteration` 带上反馈打断当前轮次重来。

运行时还把三类失败拆得很清楚：**信封编译失败**（压根没启动执行器）、**候选本身不达标/编译不过**（记入评测诊断，不动已有 `Incumbent`）、**基础设施故障**（走独立技术重试，不浪费寻优轮次）。

### 3. 为 RSI 铺好底座：调试和自我改进走同一条证据链

大家聊 RSI（Recursive Self-Improvement），很容易一上来就想写一个自动改 Prompt 的 Meta-Agent。但真动手做就会发现，整个 `执行 (a1 → r1, t1) → 提案 (a2) → 验证 (a1 vs a2) → 更新` 闭环里，最先卡住人的往往不是「生成提案」，而是**实验能不能复现、变量控不控得住、改动能不能归因**：

- Prompt、Skill、注入的经验（`memories`）、工具权限、搜索参数甚至 Workflow 拓扑都可能被修改，没版本化就说不清是谁起的作用；
- 评测脚本或环境悄悄变了，分数涨了也不知道是策略变好还是题变简单了；
- 改一次策略就从头重跑，成本高，而且前置步骤的随机性会把对照实验搅浑。

所以 ADF 把**日常可调试性**和 **RSI 底座**做成同一套机制：

1. **全资产摘要化 + 免模型 Diff**：Prompt、Skill、经验条目、工具权限全部按 `{ id, version, digest }` 编进 `CompiledEnvelope`。真正调模型前，调用 `preview` 就能看到完整的下发信封和改动前后的字段级 Diff。
2. **基于事件流的 `Trajectory` 投影**：不另建第二套遥测库，直接从内核事件流纯函数投影出结构化轨迹，清晰记录每轮候选、硬校验失败、人工打断和工具重试——既是排障依据，也是后续从「情景记忆 → 经验条目 → 确定性规则」做反思沉淀的原始素材。
3. **静止检查点隔离 Fork + 锁死考题的 `EvalGate`**：在任意静止的串行阶段边界（无在途执行时，含 `Loop` 内各轮的步骤边界）都会留存不可变 `RunCheckpoint`。从这里分叉出基线 Fork 和提案 Fork，复用已跑完的前缀（篡改前缀会被直接拦截）、恢复帧栈和剩余预算，在**完全锁定的 `evalSpecDigest`** 下跑完对照，直接给出可追溯的 `accept` 或 `reject`。

一句话总结 ADF 在评测与演化上的铁律：**`generatorEnvelopeDigest` 负责归因，`evalSpecDigest` 负责可比性**。提案永远不能顺手改考题。

```mermaid
flowchart TB
    Prefix["已跑完的前缀 (冻结不可篡改)\n例: prepare_baseline 或 Loop 第 1 轮步骤 B 完毕"] --> CP["静止检查点 RunCheckpoint\n恢复帧栈 · 冻结输入 · 剩余预算 · 已有 Incumbent"]

    CP --> Edit["基于 Trajectory 反思，修改未来节点策略\nPrompt · memories[] · 路由阈值\n生成 EvolutionProposal 存入 CAS"]
    Edit --> Diff["免模型预览 CompiledEnvelope Diff"]

    CP --> Base["基线 Fork (a1)\n原策略 · 锁定 evalSpecDigest"]
    Diff -->|"确认变更后执行"| Prop["提案 Fork (a2)\n新策略 · 同一 evalSpecDigest"]

    Base --> Gate["EvalGate 受控对照\n核验双侧 bundleDigest 与同一评测基准"]
    Prop --> Gate
    Gate --> Result["输出可追溯结论: accept / reject\n原 Run 与原工作区零污染"]
```

### 4. 几个大家常问的设计取舍

- **为什么不在框架层原生做多 Agent 自由通信（Multi-Agent）？**
  现在的 Coding Agent Harness（比如 Codex、AGY）内部本身已经支持 Subagent 或树状分解。如果在框架层再叠一层自由对话的 Multi-Agent 拓扑，反而会把状态空间搞失控。ADF 的边界很明确：**框架只管确定性的任务状态机、边界隔离、卡口门禁和产物血缘**，单步内部需要多深度的探索，交给 Agent Harness 自己发挥。
- **为什么权限不能写在 YAML 或通过浏览器下发？**
  ADF 坚持**信任边界单向收口于本机宿主**。哪些外部命令可信（`trustedExecution`，按完整节点摘要绑定）、哪些评测脚本可信（`trustedEvaluators`）、允许读取哪些目录（`--allow-read-root`）以及可用的 `codex` / `agy` 路径，全由启动 Driver 时的本机参数和 `--policy` 授予。YAML 模板、提案正文和 Web 请求都无法提权；`codex` 和 `agy` 的凭据也严格按适配器隔离，绝不会漏给 shell 节点。

---

## 快速上手

### 环境要求与构建

需要 **Node.js >= 22** 和 **pnpm**。Runtime 原生构建需要 C++17 编译器，真实编译器标杆还需 `clang++` 和 `python3`：

```bash
pnpm install
pnpm build       # 编译所有 workspace 包（含 Web Inspector 静态资源）
pnpm isolation   # 预检本机 Agent / Candidate 隔离能力（macOS Seatbelt / Linux Bubblewrap+Landlock）
pnpm test        # 完整安全门禁 + 全量 Vitest 确定性与集成测试
pnpm check       # Biome 格式与 lint 检查
pnpm typecheck   # 严格 TypeScript 类型检查
```

### 1. 新流程：运行原生 LangGraph 示例

完成上面的构建后，进入示例目录。在本机用仓库自带的工单导入和 Python 验证器跑一次；不需要 API Key，也不需要配置 A/B 实验。

```bash
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
state="$(mktemp -d)/state"
node packages/cli/dist/bin.js run ticket-import --data-dir "$state"
# 如果中断，用同一个状态目录继续：
node packages/cli/dist/bin.js run ticket-import --data-dir "$state" --resume
```

写新流程时从 [这个 StateGraph 定义](benchmarks/workflow-ticket-import/langgraph/workflow.mjs) 开始。要跑并行或对照实验，见[示例说明](benchmarks/workflow-ticket-import/langgraph/README.md)。当前版本的动态派发不支持 `maxConcurrency: 1`；单槽设备的并发上限由执行器队列保证。

本机有受信宿主策略时，也可以用 `adf native` 启动原生 `bug-triage` / `compiler-opt`。入口只接收受信 Shell 和真实隔离评测，不接收任意图模块。审批和续跑用同一个私有运行目录。见[本机原生 CLI](docs/design/native-workflow-migration.md#local-owner-cli)。

### 2. 已有流程：用 YAML 模板和本地 Web Inspector

日常使用不需要手写底层 `WorkflowBundle` JSON。CLI 内置了两套 YAML 模板：`compiler-opt`（目标寻优）和 `bug-triage`（带人工门禁的排障修复）：

```bash
# 生成模板（可换为 bug-triage）
node packages/cli/dist/bin.js init compiler-opt --out adf.yaml

# 按需修改 adf.yaml 后启动运行（默认打印可读摘要，加 --json 输出原始 RPC 结果）
node packages/cli/dist/bin.js run adf.yaml --data-dir /tmp/adf-demo

# 启动本地 Web Inspector（仅监听 127.0.0.1，带会话令牌，--open 自动打开浏览器）
node packages/cli/dist/bin.js web --data-dir /tmp/adf-demo --open
```

> 注：生成的 `compiler-opt` 默认使用 `codex` 生成器，运行外部模型或受信评测脚本时需要由本机启动参数（`--policy` / `--codex-executable`）显式授权；如果想先免配置离线体验完整链路，可以直接跑下一节的 `--run-mock` 标杆。

Web Inspector 使用原生 HTML/CSS/ESM。选择运行后即可查看时间线、逐轮指标、检查点、派生关系和脱敏诊断，预览已记录或待提交的信封，并比较已有实验的基线和提案。浏览器支持人工门禁、提交、重试、中断轮次、取消和重查恢复。工作流启动和派生通过 CLI 或 stdio RPC 完成。

### 3. 离线跑通编译器寻优与演化对照基准（无需 API Key）

仓库自带多组离线可复现的公开入口验收基准：

```bash
# 真实 C++ 编译器 + 16 项硬校验 + 性能采样（使用本地离线 Mock 生成器）
node benchmarks/stage3a-benchmark-a-real/run_real_benchmark_a.mjs --run-mock

# 固定 4 轮轨迹验收：1.10x -> 0.95x -> 1.35x -> 编译失败，删目录重启后从 CAS 取回 C3 复验
pnpm --filter @adf/cli exec vitest run tests/benchmark-a.test.ts

# 跨领域工作流结构对照（工单导入路由：with-legacy accept / without-legacy reject + 重启复核）
node benchmarks/workflow-ticket-import/run.mjs --state-dir /tmp/adf-ticket-state --out /tmp/adf-ticket-report.json
```

更多实测与演化实验见：
- GEPA 编译器 Prompt 演化对照（离线闭环与真实对照）：[benchmarks/gepa-compiler-prompt/README.md](benchmarks/gepa-compiler-prompt/README.md)
- 真实 **Codex** / **AGY** 验收：[benchmarks/stage3a-benchmark-a-real/README.md](benchmarks/stage3a-benchmark-a-real/README.md) · [benchmarks/stage3a-real-agy/README.md](benchmarks/stage3a-real-agy/README.md)

### 4. 从 Python 宿主嵌入调用

Python 薄客户端仅依赖标准库，通过 `adf serve-stdio` 与常驻 Driver 通信（API 细节与 conformance 矩阵 `C1-C4` 见 [clients/README.md](clients/README.md)）：

```bash
# Python 3（仅标准库）
python3 clients/python/example.py node packages/cli/dist/bin.js serve-stdio --data-dir /tmp/adf-py
```

---

## 目录结构

```text
adf/
├── packages/
│   ├── kernel/          # 零依赖纯函数内核（DAG 校验、状态机、Loop/Incumbent、Fork、Trajectory）
│   ├── experiment/      # 跨 Run 实验与 RSI 契约（EvolutionProposal、EvalGateSpec、EvalGateVerdict）
│   ├── plugin-sdk/      # 插件接口与 CompiledEnvelope Diff
│   ├── protocol/        # adf.rpc/v1 线协议（NDJSON、CAS Spill、错误码、服务端分发）
│   ├── runtime/         # SQLite 单写者存储、CAS/Git 快照、OS 隔离监管、内置插件（codex/agy/shell/router）
│   └── cli/             # adf CLI、YAML 模板展开器与零构建本地 Web Inspector
├── clients/             # Python 薄客户端与 conformance 测试矩阵
├── fixtures/            # Stage 1 黄金夹具、摘要向量与静态校验负向用例
├── benchmarks/          # 编译器寻优、GEPA Prompt 演化、工单导入工作流对照与真实 Codex/AGY 验收
└── docs/                # 产品蓝图、架构概设、Stage 1~3 详设与编码规范
```

---

## 当前边界与后续方向

v1 刻意把边界收得很紧，先把单机与底座做扎实：

- **目前不做多用户服务端与原生 C++/Rust 宿主嵌入**：专注单人单机 Agent 引擎、Python/TS 编程接口与轻量本地观测控制（早期 C++/Rust 客户端已移出主线，保留在 Git 历史中按需取回）。
- **先打牢 RSI 底座，优化器留在 Engine 外部**：v1 已跑通不可变证据链、`EvolutionProposal` / `EvalGate` 受控对照以及外部 GEPA Prompt 演化闭环；搜索、反思、预算分配与 Pareto 选择由外部实验程序驱动，保持 Engine 内核精干。
- **平台与隔离说明**：支持 **macOS 与 Linux**。标准部署下强制 OS 级 fail-closed 隔离（macOS 为 Seatbelt，Linux 为 Bubblewrap + Landlock）；若宿主环境无法提供 OS 隔离，仅允许由本机 owner 显式签署 `consent.json` 后使用可审计的 `unisolated` 部署（详见 [docs/engineering/linux-compatibility.md](docs/engineering/linux-compatibility.md) 与 [docs/engineering/unisolated-deployment.md](docs/engineering/unisolated-deployment.md)）。

---

## 设计文档

- 产品蓝图与验收标杆：[docs/prd/agent-driver-v1.md](docs/prd/agent-driver-v1.md)
- 架构概设与核心契约：[docs/architecture/agent-driver-v1.md](docs/architecture/agent-driver-v1.md)
- Stage 1 · Pure Kernel 规格：[docs/design/stage1-kernel-spec.md](docs/design/stage1-kernel-spec.md)
- Stage 2 · Runtime 与协议规格：[docs/design/stage2-runtime-spec.md](docs/design/stage2-runtime-spec.md)
- Stage 3 · 客户端、模板与 Web Inspector 规格：[docs/design/stage3-spec.md](docs/design/stage3-spec.md)
- 编码与可读性规范：[docs/engineering/coding-standards.md](docs/engineering/coding-standards.md)
- Linux 兼容性与隔离说明：[docs/engineering/linux-compatibility.md](docs/engineering/linux-compatibility.md) · [docs/engineering/unisolated-deployment.md](docs/engineering/unisolated-deployment.md)
