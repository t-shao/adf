# ADF (Agent Driver Framework)

ADF 是一个本地优先、可编程、可调试的 **Agent 引擎**。它不是多 Agent 聊天编排库，也不是重型团队协作平台，而是面向 **模型适配、性能优化、自动化评测与 Prompt/Workflow 演化实验（如 GEPA）** 的本地驱动底座——让你可以通过 CLI、TypeScript/JavaScript 或 Python 薄客户端，以确定、可控、可复现的方式驱动 Coding Agent。

---

## 新流程：优先直接定义 LangGraph 图

**新建 JavaScript 工作流，优先用原生 `StateGraph` 定义、编译和执行。** ADF 不再要求新流程另写一份 YAML 或 `wf.ir/v1`。流程节点、条件路由、并行汇合和图检查点由 LangGraph 管理；任务回执、产物和独立验收沿用 ADF 的契约。

现有模板仍用 YAML 提供参数，流程由原生 LangGraph 定义。CLI、本机 Web Inspector 和 Python stdio 均走原生入口。旧 IR、旧 RPC 和旧检查点不接入首版；需要复现时使用[固定归档](docs/engineering/legacy-archive.md)。本机入口不接受任意图代码或调用方指定的生产执行器。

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

ADF 以本地进程运行。使用 SQLite 保存检查点与回执，使用本地内容寻址存储（CAS）保存可复核的产物。普通运行不需要配置 A/B 实验。

## 当前架构

| 职责 | 负责组件 |
| --- | --- |
| 图定义、编译、节点推进与检查点 | LangGraph JS |
| 节点准入、隔离执行、任务回执与产物血缘 | ADF 本机运行时 |
| 评测约束、对照与是否采纳 | ADF 的评测契约与 EvalGate |
| 基于开发证据生成提案 | 外部优化器，例如 GEPA |
| 时间线、执行状态与排障 | 可选 OpenTelemetry，默认关闭 |

判定依据是 ADF 保存的回执、产物和评测报告，不是采样后的 trace。留出集证据不回流到反思。工作流配置、模型提案和 Web 请求都不能扩大本机宿主授予的权限。详见[当前架构](docs/architecture/native-workflow.md)。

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

### 2. 原生模板和本机 Web Inspector

首版默认使用 LangGraph。提供模板配置和明确的宿主执行策略后，用同一个私有运行目录查看、审批、续跑和取消：

```bash
node packages/cli/dist/bin.js run --config adf.yaml --data-dir /tmp/adf-state --policy owner-policy.json
node packages/cli/dist/bin.js status --data-dir /tmp/adf-state --policy owner-policy.json
node packages/cli/dist/bin.js web --data-dir /tmp/adf-state --policy owner-policy.json --open
```

本机 Inspector 默认只读，只监听回环地址。需要审批或取消时分别加 `--allow-decisions`、`--allow-cancel`。Codex 还需明确指定受信可执行文件。配置、审批和恢复的例子见[本机原生 CLI](docs/design/native-workflow-migration.md#local-owner-cli)；AGY 不在首版范围内。

旧 Driver、旧 Inspector 和旧调度源码已退出当前分支。历史基准和协议回归见[固定归档](docs/engineering/legacy-archive.md)。

### 3. 离线验证原生工作流

- [工单导入对照](benchmarks/workflow-ticket-import/langgraph/README.md)：从同一个检查点比较新旧策略，验证接受、拒绝和重启复核。
- [编译器 Prompt 演化](benchmarks/gepa-compiler-prompt/README.md)：运行原生 GEPA 离线闭环，不需要 API Key 或旧版产物。

### 4. 查看 OTel 时间线（可选）

按[原生工作流可观测指南](docs/engineering/native-tracing.md)配置本机 OTLP 接收器，例如 Jaeger。当前覆盖原生 CLI 模板及编译器 GEPA 基准。Web Inspector 不是 trace 看板。

### 5. 从 Python 宿主嵌入调用

Python 薄客户端仅依赖标准库。默认 `adf serve-stdio` 使用宿主预先登记的本机流程：

```bash
node packages/cli/dist/bin.js serve-stdio --registry profiles.json --data-dir /tmp/adf-python
```

客户端用法及登记格式见 [clients/README.md](clients/README.md)。旧客户端矩阵保留用于归档兼容验证，不代表首版要求部署旧 Driver。

---

## 目录结构

```text
adf/
├── packages/
│   ├── kernel/          # 零依赖数据、摘要与执行证据契约
│   ├── experiment/      # 跨 Run 实验与 RSI 契约（EvolutionProposal、EvalGateSpec、EvalGateVerdict）
│   ├── plugin-sdk/      # 插件接口与 CompiledEnvelope Diff
│   ├── protocol/        # 本机入口共享的协议类型与校验
│   ├── runtime/         # 原生图适配、隔离执行、回执、CAS、可选 OTel
│   └── cli/             # adf CLI、原生 YAML 参数、本地 Web Inspector
├── clients/             # Python 薄客户端与 conformance 测试矩阵
├── fixtures/            # Stage 1 黄金夹具、摘要向量与静态校验负向用例
├── benchmarks/          # 原生编译器寻优、GEPA Prompt 演化和工单导入对照
└── docs/                # 现行架构、使用指南、历史设计与工程规范
```

---

## 当前边界与后续方向

v1 刻意把边界收得很紧，先把单机与底座做扎实：

- **目前不做多用户服务端与原生 C++/Rust 宿主嵌入**：专注单人单机 Agent 引擎、Python/TS 编程接口与轻量本地观测控制（早期 C++/Rust 客户端已移出主线，保留在 Git 历史中按需取回）。
- **先打牢 RSI 底座，优化器留在 Engine 外部**：v1 已跑通不可变证据链、`EvolutionProposal` / `EvalGate` 受控对照以及外部 GEPA Prompt 演化闭环；搜索、反思、预算分配与 Pareto 选择由外部实验程序驱动，保持 Engine 内核精干。
- **平台与隔离说明**：支持 **macOS 与 Linux**。标准部署下强制 OS 级 fail-closed 隔离（macOS 为 Seatbelt，Linux 为 Bubblewrap + Landlock）；若宿主环境无法提供 OS 隔离，仅允许由本机 owner 显式签署 `consent.json` 后使用可审计的 `unisolated` 部署（详见 [docs/engineering/linux-compatibility.md](docs/engineering/linux-compatibility.md) 与 [docs/engineering/unisolated-deployment.md](docs/engineering/unisolated-deployment.md)）。

---

## 设计文档

- 当前架构与边界：[原生工作流架构](docs/architecture/native-workflow.md)
- 本机 CLI、配置与恢复：[原生工作流迁移记录](docs/design/native-workflow-migration.md#local-owner-cli)
- 可观测性：[原生工作流 OTel 指南](docs/engineering/native-tracing.md)
- 历史 Driver / IR / RPC：[固定归档与复现方法](docs/engineering/legacy-archive.md)
- 编码与可读性规范：[docs/engineering/coding-standards.md](docs/engineering/coding-standards.md)
- Linux 兼容性与隔离说明：[docs/engineering/linux-compatibility.md](docs/engineering/linux-compatibility.md) · [docs/engineering/unisolated-deployment.md](docs/engineering/unisolated-deployment.md)
