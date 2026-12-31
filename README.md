# ADF · Agent Driver Framework

ADF 是面向生产自动化的本机 Agent 执行、评测与持续改进框架。它把开放式解题留给节点内的 Agent，把生产落地必须确定的**流程管控、权限审批、OS 沙箱隔离、崩溃恢复、经验治理与独立验收**下沉到框架里。

以 **C++ 算子 Kernel 优化**为例，把 Agent 投入日常生产时，工程团队很快会面对两个问题：**这一次交付哪份候选代码？** 流程图按数值等价校验和实测加速比决定取舍，不靠模型自评。**下一次还要沿用这套做法吗？** 经核验的开发事实沉淀为按需调取的 Memory，再由独立测试集对照（RSI）决定要不要升级成稳定的 Prompt 或 Skill。

[外部工作流指南](docs/guides/external-workflows.md) · [架构推导与分层设计](docs/architecture/overview.md) · [场景协作与排查](docs/architecture/scenarios.md) · [源码与扩展参考](docs/architecture/implementation.md) · [快速上手](#快速上手) · [本机审批示例](docs/design/quickstart.md) · [Python 客户端](clients/README.md)

## 30 秒看懂 ADF 为什么这样设计

把 Agent 从个人对话推进到生产自动化，工作流的核心意义是 **Lowering（从抽象计划下沉为确定性执行结构）**。ADF 的四条核心选型都由此导出（[完整推导过程](docs/architecture/overview.md)）：

1. **直接采用原生 LangGraph `StateGraph` 作为唯一调度器**：流程路由、循环上限、并发和人工审批由图确定执行，不另造第二套 Workflow IR 或第二个调度器；框架本身零内置业务工作流，团队可直接参考 `examples/` 中的独立样例或将自有 `StateGraph` 登记进宿主，复用全套授权、隔离、恢复、工作台回放与评测底座。
2. **框架守住确定性状态机，不内置无约束 P2P Multi-Agent**：节点内的探索和子任务协作由已准入的编码代理运行时（Agent Harness，如 Codex / AGY，即 Antigravity CLI）自行完成；若任务确实需要跨工作流动态选路或按需返工，则交由工作流外层的受控编排者（规划中的 [Goal 与 HyperAgent](docs/architecture/implementation.md#goal-与-hyperagent)），而不是让节点突破图约束。
3. **单次运行主链路与跨运行服务解耦**：跑通一次受控工作流零外部服务依赖；按需开启高频更新的 **Memory**（启动冻结快照，通过本机只读 MCP 渐进式披露）与低频稳定的 **Skill / Prompt**，避免上下文膨胀与运行期漂移。
4. **提案搜索与独立验收分离（RSI）**：当前阶段先从安全面最小的单节点 Prompt / Skill 纯文本改进切入（后续按更高审查门槛渐进扩展至 Skill 脚本与工作流版本演化）；提案可来自项目内开发事实筛选、标准 Agent 轨迹格式 **ATIF 2.0** 的开发反思或外部优化器（如 GEPA），但所有变更均须经过环境固定、独立测试集对照与负责人审批（注册工作流及严格模式另强制单假设与三分区约束），才能进入 `stable` 版本账本。

## 五层架构与模块分工

围绕生产自动化的五项硬诉求（流程管控、安全防护、Agent 与外部系统通信边界 A2X、资产统筹、可观测与 RSI 底座），ADF 纵向按信任边界分为五层，03–05 层按「左侧单次运行必选 / 右侧跨运行可选」解耦，底部配套旁路追踪与四个无进程的纯契约包保证跨层摘要与接口稳定：

![ADF 分层系统架构图。纵向分为接入、宿主管控、编排与资产、执行与验收、持久化五层；02 层说明内置宿主 Workflow Host 建在宿主基础库 @adf/runtime/host 之上；03–05 层分为左侧单次运行主链路与右侧可选项目服务；底部标明旁路 OpenTelemetry 追踪及四个基础契约包分别被哪一层引用。](docs/architecture/adf-system.svg)

| 层次 | 包含模块 | 职责与设计边界 |
|---|---|---|
| **01 接入** | CLI · Python stdio · Web 工作台 / Inspector · JS/TS 嵌入 | 提交任务、工作流图预览与路径回放、逐轮指标对比及人工审批发布；只负责触发与观察，不持有最终执行权限 |
| **02 宿主管控** | 内置宿主 `Workflow Host (@adf/cli)` · 宿主基础库 `@adf/runtime/host` | **信任边界收口**：策略准入、外部 `StateGraph` 登记、多任务工作区、审批与恢复。开箱用 `Workflow Host`，深度集成可直接调用 `@adf/runtime/host`。原则恒定：**调用方选任务，宿主定权限** |
| **03 编排与资产** | 左侧 LangGraph `StateGraph` · 右侧 `Memory` / `ProjectRsi` | 左侧负责条件分支、预算、中断与历史轮次探索分支（`fork`）；右侧负责按角色冻结经验快照、单假设 RSI 提案与 `stable` 版本/回滚/撤销管理 |
| **04 执行与验收** | `Compiler` · `TaskWorker` · 本机后端 · 插件 · `EvalGate` | 编译固定信封并复核批准摘要；监管宿主已审核的普通 Shell，并将 **Agent（Codex / AGY）与待测代码分别运行在独立 OS 沙箱内**；Codex 经本机只读 MCP 调取详情与归档原件；验收支持数值门禁与工作流自定义规则 |
| **05 持久化** | 运行目录 / [Run Archive](docs/design/run-archive.md) · `memory.sqlite`（+ 旁路 OTel） | `graph.sqlite`（流程位置）、`receipts.sqlite`（回执与审批）与内容寻址存储（CAS）原件分离保证崩溃不重跑；按需读取 [ATIF 2.0 轨迹](docs/design/agent-trajectories.md)；项目库管开发事实与演进账本；底部旁路 OTel 只查耗时 |
| **基础契约包** | `kernel` · `protocol` · `plugin-sdk` · `experiment` | 纯库，不独立运行：`kernel` 全层共用（零外部依赖规范化 SHA-256），`protocol` 管 01↔02 通信，`plugin-sdk` 管 04 执行插件，`experiment` 管 04 证据校验与 `EvalGate` |

[完整架构推导](docs/architecture/overview.md) · [六个包的依赖关系](docs/architecture/implementation.md#模块依赖) · [源码导航](docs/architecture/implementation.md#代码导航)

## 常见场景与入口选择

| 我想做什么 | 对应模块与能力 | 从这里开始 |
|---|---|---|
| **体验多任务自主运行、历史探索与跨任务工作台** | 工作区提交、运行中注入建议、图预览与路径回放、历史分叉探索、Memory 与 RSI 视图 | [自主运行与工作台示例](examples/autonomous-runs/README.md)（确定性演示，无需模型账号）· [快速上手](#快速上手) |
| **接入自己的 LangGraph 工作流** | 受信宿主登记自有 `StateGraph`，复用审批、恢复、工作台预览/回放、开发反馈与独立验收 | [外部工作流接入指南](docs/guides/external-workflows.md) · [最小样例](examples/registered-workflow/README.md) · [登记本机适配器](docs/design/workflow-host.md#登记本机适配器) |
| **体验人工审批、单次 Inspector 与崩溃恢复** | 独立样例 `examples/bug-triage` / `examples/compiler-opt`、审批中断、回执复用与安全取消 | [本机审批示例](docs/design/quickstart.md) · [调试与恢复指南](docs/architecture/scenarios.md#工作流调试) |
| **在真实算子优化上试跑 Codex + Hindsight** | Apple Silicon + Clang 编译校验、真实 Codex 调用与可选跨运行记忆服务 Hindsight | [原生编译优化示例](examples/native-compiler/README.md) |
| **不用模型账号跑通一次离线并行流程** | 独立 `StateGraph` 样例（工单校验与隔离），产出 `report.json` | [离线工单导入](#运行离线工单导入示例) · [并行验证说明](benchmarks/workflow-ticket-import/langgraph/README.md) |
| **对接外部调度系统或嵌入自有 JS/TS 宿主** | Python stdio RPC（`adf.rpc/v1` + 幂等键）或直接组合 `@adf/runtime/host` | [Python 客户端](clients/README.md) · [宿主基础库 API](packages/runtime/src/host/index.ts) |
| **让历史经验安全演进为稳定 Prompt / Skill** | 角色 Memory 快照、开发轨迹反思、单假设与三分区留出对照、人工发布与回滚 | [Memory 与 Recall](docs/design/workflow-memory.md) · [RSI 资产验收与发布](docs/design/workflow-rsi.md) |

## 快速上手

在 Linux 或 macOS 的仓库根目录执行。推荐环境见 [CI 配置](.github/workflows/compatibility.yml) 与 [package.json](package.json)（需 Node.js ≥ 22，CI 固定 24.22.3；以及 pnpm、匹配 Node 头文件、C++17 编译器和 Python 3，本机 ATIF 2.0 读取器另需 Python 3.12+；Linux 原生构建另需 Landlock 开发头文件，详见[平台工具链指南](docs/engineering/linux-compatibility.md#开发工具链)）。

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 体验自主运行和跨任务工作台（推荐第一站）

完成构建并通过隔离检查（`pnpm isolation`）后，启动内置完整演示：

```bash
python3 examples/autonomous-runs/run.py --demo --open
```

示例使用确定性生成器，无需模型账号或 API 密钥，但授权、OS 沙箱、检查点与回执全部真实运行。你可以在工作台中：

- 预览 LangGraph 工作流结构、回放执行路径并对比逐轮指标；
- 在运行中向解析器修复任务补充人工建议；示例默认已生成 `artifact` 历史产物分支，也可基于已完成轮次继续发起分叉探索（无界面单独体验分支可运行 `--explore`）；
- 在「经验与改进」里追溯历史实测、查看留出对照结果与资产版本变更。

### 运行离线工单导入示例

若想在无隔离依赖下先跑通一条独立 `StateGraph` 流程：

```bash
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
state="$(mktemp -d)/state"
node examples/ticket-import/host.mjs --data-dir "$state"
# 续跑或复核已有报告
node examples/ticket-import/host.mjs --data-dir "$state" --resume
```

默认样例会交付 2 条并隔离 2 条工单（`hardGatePassed: true`）。工单示例使用独立状态目录格式；要体验完整模板审批与 Inspector，请转到[本机审批示例](docs/design/quickstart.md)。

## 核心运行边界

- **最小权限与隔离分离**：Workflow Host 默认使用 `standard` 部署（模板运行模式为 `debug`）；标准部署分别检查 Agent（Codex / AGY）与受管评测中 Candidate 的真实 OS 隔离能力（Linux 为 Bubblewrap / Bubblewrap + Landlock，macOS 为 Seatbelt），缺失即拒绝执行，绝不自动回退。普通 Shell 仅运行宿主审核命令，具有宿主权限，不用于隔离不受信候选。
- **显式非隔离开发部署（`unisolated`）**：独立 CLI 和外部注册原生图可由负责人在非 root 账户与全新私有目录中显式选择 [`unisolated` 开发部署](docs/engineering/unisolated-deployment.md)（此时 Agent 与 Candidate 具有执行账户宿主权限）。只读 Codex 任务支持[一次授权复用本机登录](docs/engineering/unisolated-deployment.md#本机-codex-一次授权)。受信私有环境须按[材料授权要求](docs/engineering/unisolated-deployment.md#材料授权)处理获批开发材料，内网位置和部署同意均不授予数据访问或外发权限。非隔离运行禁止用于项目 Memory、RSI、共享工作台、开发轨迹或隔离验收。
- **独立 Agent 授权与轨迹开关**：`codex@1` 与 `agy@1` 独立绑定程序、版本与凭据（按节点授权并逐次审批或限定预授权；AGY 仅支持文件输出）。本机专用登录、浏览器登录与[开发轨迹](docs/design/agent-trajectories.md)仅在 `standard` 部署下可用（详见[实测边界](docs/engineering/agent-trajectory-acceptance.md)）；开发轨迹默认关闭，仅在节点与宿主双边同意后留存，且验证侧严禁开启。
- **观测与状态隔离**：本机工作台 / Inspector 仅监听回环地址且默认只读，写操作需按权限逐项显式开启；可选 OpenTelemetry 仅作实时耗时观测，不参与恢复与验收裁决。
- **目录与版本约束**：每次运行独占尚不存在的私有目录，后续操作保持同一目录、策略文件内容和程序绑定。历史旧 Driver、IR 与旧状态不自动迁移，复现方式见[固定归档](docs/engineering/legacy-archive.md)。

## 开发验证

```bash
pnpm check        # Biome 格式与 Lint 检查
pnpm typecheck    # 严格 TypeScript 类型检查（含测试与夹具）
pnpm isolation    # 检查 Agent 与 Candidate 真实 OS 隔离可用性
pnpm test         # 强制双隔离预检通过后执行全量门禁与回归测试
```

受限 Linux 环境可运行 `pnpm test:portable`（跳过 `[os-agent]` / `[os-candidate]` 系统用例，不能替代完整隔离验收）。详见[云环境配置](docs/engineering/cloud-environment.md)和[Linux 隔离验收](docs/engineering/linux-isolation-acceptance.md)。

### 继续阅读

- [场景协作与排查手册](docs/architecture/scenarios.md) · [源码与扩展参考](docs/architecture/implementation.md) · [编码规范](docs/engineering/coding-standards.md)
- [Run Archive 设计](docs/design/run-archive.md) · [自主运行工程说明](docs/engineering/autonomous-runs.md) · [OTel 时间线](docs/engineering/tracing.md)
- [编译器 GEPA 基准](benchmarks/gepa-compiler-prompt/README.md) · [外部优化器 RSI 对照](benchmarks/rsi-optimizer-study/README.md) · [Memory 与 RSI 实验记录](benchmarks/memory-hindsight/README.md) · [离线试验边界](docs/design/workflow-rsi.md#离线试验边界)
