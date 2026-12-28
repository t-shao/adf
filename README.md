# ADF · Agent Driver Framework

ADF 是面向生产自动化的本机 Agent 执行、评测与持续改进框架，直接采用 LangGraph JS 作为唯一流程调度器。它把开放式解题留给节点内的 Agent，把生产落地必须确定的**流程编排、权限审批、OS 沙箱隔离、崩溃恢复与可复核评测**下沉到框架里。

以**算子 Kernel 优化**为例，工程团队常要做两个判断：**这次交付哪份候选代码？** 流程图按正确性校验和实测加速比选优。**下次还要沿用这套优化方法吗？** 项目把验证过的开发记录存成可按需调取的 Memory，再用独立测试集对照（RSI）决定要不要发布新的 Prompt 或 Skill。

[设计思路与分层架构](docs/architecture/overview.md) · [常见场景与模块协作](docs/architecture/scenarios.md) · [源码与扩展参考](docs/architecture/implementation.md) · [快速上手](#快速上手) · [本机审批示例](docs/design/quickstart.md) · [Python 客户端](clients/README.md) · [开发验证](#开发验证)

## 分层架构与模块分工

![ADF 分层系统架构图。纵向分为接入、宿主管控、编排与资产、执行与验收、持久化五层；02 层说明内置宿主 Workflow Host 建在宿主基础库 @adf/runtime/host 之上；03–05 层分为左侧单次运行主链路与右侧可选项目服务；底部标明旁路 OpenTelemetry 追踪及四个基础契约包分别被哪一层引用。](docs/architecture/adf-system.svg)

| 层次 | 包含模块 | 职责与核心规则 |
|---|---|---|
| **01 接入** | CLI · Python stdio · Web 工作台 / Inspector · JS/TS 嵌入 | 命令行、外部系统接入（stdio RPC）、本机浏览器工作台（观测 / 探索 / 审批发布），以及自有程序进程内调用 |
| **02 宿主管控** | 内置宿主 `Workflow Host (@adf/cli)` · 宿主基础库 `@adf/runtime/host` | `Workflow Host` 是基于 `@adf/runtime/host` 搭好的开箱即用宿主；自有程序可跳过 CLI 直接调 `@adf/runtime/host`。原则不变：**调用方选任务，宿主定权限** |
| **03 编排与资产** | LangGraph `StateGraph` · `Memory` / `ProjectRsi` | 左侧以原生图作为**唯一流程调度器**（含历史轮次探索分支）；右侧按角色冻结经验快照，管理资产的 `stable` 稳定指向、历史版本与撤销 |
| **04 执行与验收** | `TaskWorker` · 本机后端 · 插件 · `EvalGate` | 启动前复核批准摘要（或预授权范围）；**Agent 与待测代码分别运行在 OS 沙箱内**；Codex 经本机只读 MCP 调取详情与归档原件；RSI 支持数值门禁与工作流验收规则 |
| **05 持久化与旁路** | 运行目录 · [Run Archive](docs/design/run-archive.md) · `memory.sqlite` · OTel | 断点与回执分开保存保证崩溃恢复不重跑；Run Archive 串联逐轮证据支撑工作台与原件回查；项目库存开发事实和版本日志；可选 OTel 只查耗时 |
| **基础契约包** | `kernel` · `protocol` · `plugin-sdk` · `experiment` | 纯库，不独立运行：`kernel` 全层共用（零外部依赖哈希与数据结构），`protocol` 用于 01↔02 层通信，`plugin-sdk` 用于 04 执行层，`experiment` 用于 04 验收层 |

[放大分层图](docs/architecture/adf-system.svg) · [框架边界与设计思路](docs/architecture/overview.md#设计思路与框架边界) · [六个包的依赖关系](docs/architecture/implementation.md#模块依赖) · [源码导航](docs/architecture/implementation.md#代码导航) · [Agent 轨迹与 ATIF 2.0](docs/design/agent-trajectories.md)

## 常见场景与模块协作

| 使用场景 | 主要参与模块 | 从文档中了解 |
|---|---|---|
| [正常运行（算子 Kernel 优化）](docs/architecture/scenarios.md#正常运行) | `CLI/stdio` → `Workflow Host` → `StateGraph` → `TaskWorker` + OS 沙箱 | 一次提交如何经授权审批、沙箱生成与评测，选出并输出最优代码 |
| [多任务探索与工作台](docs/architecture/scenarios.md#多任务探索与工作台) | `submit / suggest / fork` → 工作区 + `Run Archive` → Web 工作台 | 如何并行跑多任务、运行中注入建议、按产物/状态分叉探索并对比成果 |
| [工作流调试与恢复](docs/architecture/scenarios.md#工作流调试) | `CLI/工作台` → `Workflow Host` → `graph.sqlite` + `receipts.sqlite` (+ OTel) | 如何处理审批暂停、崩溃后复用回执、安全取消以及排查慢步骤 |
| [跨运行经验积累（Memory）](docs/architecture/scenarios.md#经验积累) | `操作层` → `FeedbackLedger` + `Run Archive` → `MemoryRun` → 只读 MCP | 验证过的开发事实与归档原件如何冻结成快照，供下次运行按编号调取 |
| [RSI 资产验收与发布](docs/architecture/scenarios.md#rsi-验收与发布) | `ProjectRsi`（或 GEPA）→ 独立对照 → `EvalGate`/规则 → SDK/工作台发布 | 如何由所有者发起独立对照、审核发布，管理 `stable` 稳定指向、回滚与撤销 |
| [外部系统接入与嵌入](docs/architecture/scenarios.md#外部接入与嵌入) | `Python stdio (adf.rpc/v1)` / `@adf/runtime/host` | 如何通过 `profile` + 幂等键对接外部调度，或跳过 CLI 嵌入自有宿主 |

## 选择入口

| 我想做什么 | 从这里开始 | 运行方式 |
|---|---|---|
| 体验多任务自主运行、历史探索与跨任务工作台 | [自主运行与工作台示例](examples/autonomous-runs/README.md) · [原生编译优化示例](examples/native-compiler/README.md) | 确定性演示无需模型账号；Apple Silicon 另提供真实 Codex + Hindsight 算子优化示例 |
| 不用模型账号，跑通一次导入和验证 | [工单导入](#快速上手) | 仓库自带的独立示例，输出 `report.json` |
| 审核诊断后再修复，或迭代优化算子代码 | [本机 Workflow Host](docs/design/workflow-host.md) | `bug-triage` 或 `compiler-opt` 模板，支持 CLI、stdio 和本机工作台 |
| 在 CLI、Python 和工作台运行自己的 LangGraph 图 | [外部工作流示例](examples/registered-workflow/README.md) · [接入契约](docs/design/workflow-host.md#登记本机适配器) | 受信宿主登记图，复用运行、审批、恢复和回放，也可[写回已核验的开发经验](docs/design/workflow-host.md#外部图的开发反馈) |
| 编写新流程，或在自己的宿主内执行 | [StateGraph 示例](benchmarks/workflow-ticket-import/langgraph/workflow.mjs) · [宿主基础库 API](packages/runtime/src/host/index.ts) | JS/TS 定义图，宿主负责授权、审批和持久化 |
| 用历史结果改进后续运行与稳定资产 | [Memory 与 Recall](docs/design/workflow-memory.md) · [RSI 资产发布](docs/design/workflow-rsi.md) | 按角色冻结经验，按需[从开发轨迹提议变更](docs/design/workflow-rsi.md#仅用开发证据提出建议)，用[单假设和独立终测](docs/design/workflow-rsi.md#单假设和独立终测)比较 Prompt / Skill，人工发布或回滚。见[试验边界](docs/design/workflow-rsi.md#离线试验边界) |

## 快速上手

在 Linux 或 macOS 的仓库根目录操作。推荐使用 [CI](.github/workflows/compatibility.yml) 的 Node.js 24.22.3 和 [package.json](package.json) 指定的 pnpm。还需匹配的 Node 头文件、C++17 编译器和 Python 3。Linux 原生构建需要 Landlock 开发头文件。工具链路径和受限环境配置见[平台指南](docs/engineering/linux-compatibility.md#开发工具链)。

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 体验自主运行和跨任务工作台

完成构建并通过隔离检查后，用 Python 3 启动[完整本机示例](examples/autonomous-runs/README.md)：

```bash
python3 examples/autonomous-runs/run.py --demo --open
```

在“成果”里展开两个输入的历史交付，在“运行”里给解析器修复补充建议，在“经验与改进”里查看历史方案与实测结果、对照验证和版本变更。示例使用确定性生成器，无需登录或 API 密钥；关闭工作台后可按终端提示重新打开已有记录。运行 `python3 examples/autonomous-runs/run.py --explore` 还可体验按产物与状态继续探索（详见[任务输入与授权](docs/design/workflow-host.md#按任务绑定输入)）。

在 Apple Silicon 上还可运行[真实 Codex 和 Hindsight 编译优化示例](examples/native-compiler/README.md)，用 Clang 编译三类 C++ 内核并在独立进程中校验与计时（需要已有的 Codex 登录和本机 Hindsight）。

### 运行离线工单导入示例

```bash
# 工单示例有独立的 npm 锁文件
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
state="$(mktemp -d)/state"
node packages/cli/dist/bin.js run ticket-import --data-dir "$state"
```

默认样例交付 A、B 两条工单，隔离另外两条。终端和 `$state/report.json` 应显示 `hardGatePassed: true`、`delivered_count: 2` 和 `quarantined_count: 2`。用同一个目录续跑或复核已完成的报告：

```bash
node packages/cli/dist/bin.js run ticket-import --data-dir "$state" --resume
```

如果首次使用了 `--parallel-validation`，恢复时也要带上它。若准备检查点尚未提交，换新目录重新运行这个离线样例。更多用法见[并行验证与策略对照](benchmarks/workflow-ticket-import/langgraph/README.md)。

**要体验审批和单次运行 Inspector，请换用[本机审批示例](docs/design/quickstart.md)。** 工单脚本有自己的状态格式，不能把它的目录传给模板的 `status`、`resume` 或 `web`。

## 本机运行边界

Workflow Host 默认使用 `standard`，模板运行模式为 `debug`。普通 Shell 执行宿主审核的命令，具有宿主权限。Codex 与 AGY 各自绑定程序和凭据，按节点授权并逐次审批（或限定预授权范围）。AGY 只支持文件输出。标准部署分别检查 Agent 和受管评测中的 Candidate 的 OS 隔离能力，缺失时拒绝对应执行。

独立 CLI 可由负责人在专用非 root 账户和全新私有目录中显式选择 [`unisolated` 开发部署](docs/engineering/unisolated-deployment.md)。此时 Agent 和 Candidate 具有执行账户的宿主权限。标准部署失败不会自动回退。受信私有环境可按[材料授权要求](docs/engineering/unisolated-deployment.md#材料授权)处理获批的开发材料。内网位置和部署同意均不授予数据访问或外发权限。非隔离运行禁止用于项目 Memory、RSI 或隔离验收。

在 `standard` 部署中，macOS 和 Linux 可在各自的机器上为 ADF [单独登录一次并复用](docs/design/agent-trajectories.md#复用本机专用登录)，无需 API Key。每次仍需执行授权，使用全新 HOME 和独立工作区。Linux 目前限指定 AGY 1.6.4 构建，[已验证隔离与失败路径](docs/engineering/agent-trajectory-acceptance.md#linux-专用登录验证)，Google 实际登录和模型调用待验。Mac 也可选择[每次尝试分别登录](docs/design/agent-trajectories.md#一次浏览器登录)。

[开发轨迹](docs/design/agent-trajectories.md)仅在 `standard` 部署下可用，默认关闭。节点与宿主明确同意后，本机按尝试保留原始交互，Inspector 或 GEPA 可通过同一宿主接口按需读取 ATIF 2.0 和匹配的开发评测。执行与验收以 ADF 回执和产物为准。见[实测范围](docs/engineering/agent-trajectory-acceptance.md)。

新运行使用**尚不存在的私有目录**，后续操作保持同一目录、策略文件内容和程序绑定。本机 Inspector / 工作台只监听回环地址，默认只读。旧 Driver、IR、旧协议和旧状态的复现见[固定归档](docs/engineering/legacy-archive.md)，当前入口不自动迁移。

## 开发验证

构建后执行以下检查。完整测试及编译类基准还需要 Clang 等[系统工具](docs/engineering/linux-compatibility.md)。

```bash
pnpm check
pnpm typecheck
pnpm isolation       # 查看 Agent 和 Candidate 各自的可用性
pnpm test            # 强制两项能力通过后运行完整测试
```

受限 Linux 可运行 `pnpm test:portable`，它排除 `[os-agent]` 和 `[os-candidate]` 用例，不能证明真实隔离。参见[云环境配置](docs/engineering/cloud-environment.md)和[隔离验收](docs/engineering/linux-isolation-acceptance.md)。

### 继续阅读

- [代码与扩展点](docs/architecture/implementation.md#代码导航) · [编码规范](docs/engineering/coding-standards.md) · [目标驱动与受控编排（尚未开放）](docs/architecture/implementation.md#goal-与-hyperagent)
- [Run Archive](docs/design/run-archive.md) · [按需查阅归档原件](docs/design/workflow-memory.md#按需查阅归档原件) · [自主运行工程说明](docs/engineering/autonomous-runs.md)
- [OTel 时间线](docs/engineering/tracing.md) · [编译器 GEPA 基准](benchmarks/gepa-compiler-prompt/README.md) · [Memory 与 RSI 实验记录](benchmarks/memory-hindsight/README.md)
