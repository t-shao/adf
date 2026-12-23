# ADF (Agent Driver Framework)

ADF 是基于 LangGraph JS 的本机 Agent 执行与评测框架。以编译优化为例，工作流让 Agent 生成候选代码，由宿主启动编译和测试，按实测指标选优。需要验证新策略时，再用同一起点和冻结的评测条件进行独立对照。

## 分层组件架构

![ADF 分层组件图。接入层和宿主管控层管理流程入口，LangGraph 编排任务，执行层调用工具，资产与证据层支撑独立验收。安全和可观测贯穿各层。](docs/architecture/adf-components.svg)

| 核心诉求 | 负责的层与组件 | 当前能力与边界 |
|---|---|---|
| **流程管控** | L2 Workflow Host · L3 [StateGraph](packages/runtime/src/workflow/compiler-opt.ts) | 显式状态转换、条件路由、有界迭代、人工审批和检查点恢复。给定相同的执行结果和审批决定，模板按固定规则推进。模型输出可能变化。 |
| **资产统筹** | L5 [AssetRef](packages/kernel/src/types.ts) 与 CAS · L4 [Compiler](packages/runtime/src/compiler.ts) 和 RunnerPlugin | [Codex](packages/runtime/src/plugins/codex.ts) 支持按摘要绑定 Prompt、Skill 和静态 Memory。内置工作流和嵌入式 SDK 可启用[跨运行反馈](docs/design/workflow-memory.md)，按角色冻结目录，由 Agent 按需 Recall。默认使用本地记录，可选接入 [Hindsight](docs/design/workflow-memory.md#可选-hindsight)。 |
| **安全防护** | L2 [HostPolicy](packages/runtime/src/policy.ts) · L4 [TaskWorker](packages/runtime/src/worker/task-worker.ts) 和 [LocalProcessBackend](packages/runtime/src/worker/local-backend.ts) | 宿主单向授予节点和凭据权限，监管进程与独立工作区。Agent 和 Candidate 分别要求对应的 OS 隔离。普通 Shell 执行宿主审核的命令，不能假定它具有相同的沙箱边界。 |
| **外部交互（A2X）** | L1 [Python / stdio](clients/README.md) · L4 [RunnerPlugin 与 ExecutionCapabilities](packages/plugin-sdk/src/types.ts) · L5 ArtifactRef | 外部程序按登记的配置调用 ADF。工作流通过受管命令和产物引用对接 Agent、编译器与评测器。业务系统需要专用适配器，外部写入的幂等和对账由集成方保证。 |
| **可观测与自我改进（RSI）** | [OTel](docs/engineering/tracing.md) · [ReceiptStore](packages/runtime/src/storage/receipt-store.ts) · [评测证据](packages/experiment/src/evidence.ts) · [EvalGate](packages/experiment/src/gate.ts) | 通过状态和 Inspector 区分目录、实际 Recall 和反馈写入。[宿主 RSI](docs/design/workflow-rsi.md) 从开发证据提名，独立留出验收，显式发布或回滚节点 Prompt 和 Skill。新运行按摘要选用。 |

[一次运行如何推进](docs/architecture/overview.md) · [本机运行指南](docs/design/workflow-host.md) · [Python 客户端](clients/README.md)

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

### 体验自主运行和工作台

完成构建并通过隔离检查后，用 Python 3 启动[完整本机示例](examples/autonomous-runs/README.md)。

```bash
python3 examples/autonomous-runs/run.py --demo --open
```

在“成果”里展开两个输入的历史交付，在“运行”里给解析器修复补充建议，在“经验与改进”里查看历史方案与实测结果、对照验证和版本变更。示例使用确定性生成器，无需登录或 API 密钥。关闭工作台后可以按终端提示重新打开已有记录。

在 Apple Silicon 上可运行[真实 Codex 和 Hindsight 编译优化示例](examples/native-compiler/README.md)。它用 Clang 编译三类 C++ 内核，在独立进程中校验结果并交替计时，支持无记忆对照、经验追溯、分支探索和独立留出验证。需要已有的 Codex 登录和本机 Hindsight，运行会消耗模型额度。

### 1. 运行原生 LangGraph 工单示例

完成上面的构建后，在仓库根目录运行。在本机用仓库自带的工单导入和 Python 验证器跑一次；不需要 API Key，也不需要配置 A/B 实验。

```bash
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
state="$(mktemp -d)/state"
node packages/cli/dist/bin.js run ticket-import --data-dir "$state"
# 如果中断，用同一个状态目录继续：
node packages/cli/dist/bin.js run ticket-import --data-dir "$state" --resume
```

写新流程时从 [这个 StateGraph 定义](benchmarks/workflow-ticket-import/langgraph/workflow.mjs) 开始。要跑并行或对照实验，见[示例说明](benchmarks/workflow-ticket-import/langgraph/README.md)。当前版本的动态派发不支持 `maxConcurrency: 1`；单槽设备的并发上限由执行器队列保证。

### 2. 工作流模板和本机 Web Inspector

LangGraph 是唯一调度器，YAML 只提供模板参数。准备好模板和宿主策略后，使用同一个私有目录查看、审批、续跑和取消。

```bash
state="$(mktemp -d)/state"
node packages/cli/dist/bin.js run --config adf.yaml --data-dir "$state" --policy owner-policy.json
node packages/cli/dist/bin.js status --data-dir "$state" --policy owner-policy.json
node packages/cli/dist/bin.js web --data-dir "$state" --policy owner-policy.json --open
```

**体验同一工作流处理不同任务**　构建后运行 `python3 examples/autonomous-runs/run.py`。两个 Python 客户端分别优化一个 8 位栈程序，验证所有输入，返回指令数与可复用的工作台命令。加上 `--explore` 可从同一轮分别按产物和状态追加探索，查看收益、改动和验证明细。示例使用确定性优化规则，无需模型凭据。详见[任务输入与授权](docs/design/workflow-host.md#按任务绑定输入)。

本机 Inspector 默认只读，只监听回环地址。需要审批或取消时分别加 `--allow-decisions`、`--allow-cancel`。Codex 还需明确指定受信可执行文件。配置、审批和恢复的例子见[本机 CLI](docs/design/workflow-host.md#workflow-host-cli)。AGY 尚未开放。

旧 Driver、旧 Inspector 和旧调度源码已退出当前分支。历史基准和协议回归见[固定归档](docs/engineering/legacy-archive.md)。

## 示例与开发指南

### 离线验证工作流

- [工单导入对照](benchmarks/workflow-ticket-import/langgraph/README.md)：从同一个检查点比较新旧策略，验证接受、拒绝和重启复核。
- [编译器 Prompt 演化](benchmarks/gepa-compiler-prompt/README.md)：运行 GEPA 离线闭环，不需要 API Key 或旧版产物。

### 查看 OTel 时间线（可选）

按[工作流可观测指南](docs/engineering/tracing.md)配置本机 OTLP 接收器，例如 Jaeger。当前覆盖 CLI 模板及编译器 GEPA 基准。时间线在接收器中查看。

### 从 Python 宿主嵌入调用

Python 薄客户端仅依赖标准库。默认 `adf serve-stdio` 使用宿主预先登记的本机流程：

```bash
node packages/cli/dist/bin.js serve-stdio --registry profiles.json --data-dir /tmp/adf-python
```

客户端用法及登记格式见 [clients/README.md](clients/README.md)。

---

## 目录结构

```text
adf/
├── packages/
│   ├── kernel/          # 零依赖数据、摘要与执行证据契约
│   ├── experiment/      # 跨 Run 实验与 RSI 契约（EvolutionProposal、EvalGateSpec、EvalGateVerdict）
│   ├── plugin-sdk/      # 插件接口与 CompiledEnvelope Diff
│   ├── protocol/        # 本机入口共享的协议类型与校验
│   ├── runtime/         # 图适配、隔离执行、回执、CAS、可选 OTel
│   └── cli/             # adf CLI、模板 YAML 参数、本地 Web Inspector
├── clients/             # Python 薄客户端与 conformance 测试矩阵
├── fixtures/            # 共享产物、评测报告与摘要夹具
├── benchmarks/          # 编译器寻优、GEPA Prompt 演化和工单导入对照
└── docs/                # 现行架构、使用指南、归档索引与工程规范
```

---

## 运行边界

Workflow Host 只接受 `standard`。Agent 与 Candidate 分别核验所需 OS 隔离，能力不足则拒绝对应执行。本版使用新的运行清单、回执和协议。升级后请为 CLI、stdio 和实验分别选择新目录，旧状态不会转换。

## 设计文档

- 当前架构与边界：[工作流架构](docs/architecture/overview.md)
- 架构演进规划：[Goal 与 HyperAgent](docs/architecture/overview.md#goal-与-hyperagent) 将支持按目标选择和组合受信工作流，保留直接运行 Workflow 的入口。
- 本机 CLI、配置与恢复：[本机运行指南](docs/design/workflow-host.md#workflow-host-cli)
- 运行证据与投影见 [Run Archive](docs/design/run-archive.md) 和 [按需查阅原件](docs/design/workflow-memory.md#按需查阅归档原件)。
- 可观测性：[工作流 OTel 指南](docs/engineering/tracing.md)
- 历史 Driver / IR / RPC：[固定归档与复现方法](docs/engineering/legacy-archive.md)
- 编码与可读性规范：[docs/engineering/coding-standards.md](docs/engineering/coding-standards.md)
- Linux 兼容性与隔离说明：[docs/engineering/linux-compatibility.md](docs/engineering/linux-compatibility.md)
