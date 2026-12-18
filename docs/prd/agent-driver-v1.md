# ADF（Agent Driver Framework）v1 产品蓝图与验收规范

> 历史设计：以下说明记录旧 Driver 时代的方案，不作为当前运行时或接口规格。
> 当前行为见[原生工作流架构](../architecture/native-workflow.md)；旧版本复现见[固定归档](../engineering/legacy-archive.md)。

> **文档状态**：`Approved Baseline (v1.0 · Refocused on Agent Engine)`  
> **范围收敛说明**：当前主线聚焦于「本地可编程、可调试的多工作流 Agent 引擎 + 外部演化实验（如 GEPA）底座」。C++/Rust 薄客户端与浏览器端重型工作流编辑/双 Fork 发起向导已从主线裁剪（保留在 Git 历史中），Web 收敛为观测 + 轻量控制（Inspector），客户端聚焦 Python 与 CLI/stdio RPC。  
> **核心定位**：面向单人单机起步的 **Agent Engine（Capability Driver）**；以「可调试性」与「RSI（自我改进）底座」为双一等公民，统一承载**目标导向优化**与**结构化 Workflow**。  
> **关联架构**：[agent-driver-v1.md](../architecture/agent-driver-v1.md) · [stage1-kernel-spec.md](../design/stage1-kernel-spec.md)

---

## 1. 产品愿景与核心应用场景

面向 AI Infra 研发与 AI-Native 基础设施场景，ADF 不再局限于重型团队审批工作台，而是定位为一个**扎实、可嵌入、可观测、可自演化的本地 Agent 驱动底座**：

1. **嵌入式能力驱动（典型标杆：AI-Native 编译器优化）**
   - 宿主组件（如 Python / C++ / Rust 编写的 AI-Native 编译器、算子调优器、基准测试框架）在需要 AI 参与的优化 pass 或探索环节，通过本地协议将「冻结输入（IR/源码/配置）+ 硬正确性验证器 + 性能评测器 + 预算」交给 ADF；
   - ADF 驱动 Agent 多轮探索生成候选、执行硬验证与 benchmark、严格追踪历史最优合法候选（`Incumbent`），最终向宿主交回**经确定性验证、可溯源的胜出产物原始引用与完整评测证据**。
2. **个人研发与问题定位 Workflow**
   - 覆盖单人日常高频研发流：SDD 功能开发、算子/框架适配、问题复现与根因排查；
   - 探索初期采用目标导向或轻量单步驱动（诊断报告即可结单）；排查与开发套路成熟后，沉淀为可复用的结构化 Workflow 模板；
   - **双模式融合**：Workflow 内部可嵌入目标导向循环节点，整个 Workflow 也可作为循环体由同一评测口径驱动寻优。

---

## 2. 产品形态与核心体验

### 2.1 首期单人单机形态（零服务端包袱）
- **嵌入式本地驱动协议（stdio JSON-RPC 2.0 + CLI）**：协议以一次优化或驱动任务为边界，大块源码、IR 和二进制通过本地内容寻址文件引用传递。Python 宿主通过主线薄客户端复用常驻本地 Driver，其他语言宿主可直接接入 stdio RPC。
- **单机轻量持久化**：单一本地运行时写入 SQLite（事件、命令回执与意图同事务提交）+ 本地不可变内容存储 / Git 保留 ref。
- **轻量本地 Web 调试与观测视图（`127.0.0.1`）**：与 CLI/宿主共享同一套事件投影与命令接口，专注提供直观的人机观测与调试体验：
  - 查看完整结构化轨迹（Run → Loop → 轮次 → Attempt → 候选 → 评测报告 → Incumbent 变化）；
  - **免模型 `CompiledEnvelope` 编译预览与前后 Diff**（精确标出指令、Skill、注入经验、工具边界及晚绑定宿主项变化）；
  - 查看逐轮指标对比曲线与失败诊断；
  - 在静止阶段检查点（含 Loop 内部阶段）发起**隔离 Fork 续测**与两版对照；
  - 响应轻量本地人工断点（`Gate`：查看冻结输入，选择继续或取消）与定向打断轮次（`abort_iteration`）。

### 2.2 双一等公民：可调试性 + RSI 底座

| 一等公民 | 核心闭环与首期落地标准 |
|---|---|
| **可调试性（Debuggability）** | ① 免模型预览与 Diff 实际下发的 `CompiledEnvelope`；<br>② 在任意静止串行阶段检查点（含 Loop 内阶段）创建隔离 Fork（恢复帧栈、冻结绑定、剩余预算与既有 `Incumbent`），改 Prompt/经验/阈值后跳过已完成前缀向后续测，且原 Run 与原工作区零污染；<br>③ 任意历史事件流可纯函数离线重建并逐批确定性重放。 |
| **RSI（自我改进底座）** | 首期严控范围不写复杂自动改写算法，但一次性预埋覆盖全演化对象（Prompt、Skill、经验记忆、工具权限、搜索参数、Workflow 拓扑）的 **5 项不可变核心契约**：<br>① 强绑定候选原件、`generatorEnvelopeDigest` 与固定 `evalSpecDigest` 的 `EvaluationReport`；<br>② 复用同一事件流的结构化 `Trajectory` 投影；<br>③ 全资产按 `digest` 显式注入 `CompiledEnvelope`（天然可预览 Diff 与归因）；<br>④ 可序列化 `EvolutionProposal` 交换格式；<br>⑤ 复用 `initFork` 与固定 `evalSpecDigest` 的 `EvalGate` 对照验收接口（首期跑通手写提案对比，后续可无缝挂入 Meta-Agent / 自动优化器）。 |

---

## 3. 首期工具链与显式非目标

### 3.1 工具链优先级
- **核心与本地 Web**：TypeScript 统一技术栈（`@adf/kernel` 严格零运行时第三方依赖），`pnpm` + Node 22+ + `vitest`。
- **Coding Agent 适配器**：优先接入 **Codex**，随后接入 **Antigravity (AGY)**（共享同一启动、停止、结构化结果契约）。
- **宿主薄客户端验证**：Stage 2 用真实编译器 pass 验证 IR 冻结导出与常驻子进程延迟。Stage 3 在主线持续验证 Python 客户端与真实 Driver 的互操作。C++ 和 Rust 客户端的实现及验收记录保留在 Git 历史中。
- **内置纯函数路由**：在 Layer 2 提供进程内零子进程开销的 `builtin:router`（用于参数枚举、指标阈值等纯数据选路）。

### 3.2 首期显式非目标（防发散）
- 中心多用户 Server、PostgreSQL 多租户、账号角色鉴权、Remote Daemon 配对；
- 飞书/钉钉/Jira 等团队协作集成、外部代码平台（GitHub/Gerrit）交付账本、团队模板发布台账；
- 跨开发机未提交代码传输（Server Git bundle）；
- `Parallel` 组换版/短路（单机算子/GPU 评测优先串行独占避免测量干扰）与并行中段 Fork；
- 自动生成/自动晋升的 Meta-Agent RSI 算法、多目标 Pareto 求解、向量检索记忆库、热 `attach` 运行中会话。

---

## 4. 两大标杆端到端验收场景

### 标杆 A · 编译器拿回正确的历史最优产物（验证目标导向寻优 + 跨重启恢复）
- **输入**：宿主提交冻结算子/IR 快照、硬正确性验证器、性能 benchmark 与 4 轮预算（目标：最大化加速比）。
- **固定夹具验收路径**：
  - 第 1 轮：`C1` 硬校验通过，`1.10×` → `Incumbent = C1`；
  - 第 2 轮：`C2` 硬校验通过，`0.95×`（退化）→ `Incumbent = C1`；
  - 第 3 轮：`C3` 硬校验通过，`1.35×` → `Incumbent = C3`；
  - 第 4 轮：`C4` **候选源码编译失败** → 评测器正常产出带诊断、无有效分数的 `EvaluationReport(hardGatePassed: false)` → `Incumbent` 仍为 `C3`。
- **验收断言**：
  1. 搜索以预算耗尽正常收尾，返回 `bestCandidateRef = C3`（保留第 3 轮原始 `ArtifactRef` 与血缘）、`bestReportRef` 与 `stopReason`；
  2. 删除临时构建目录并重启 Driver 后，宿主仍能按 digest 取回并加载 `C3` 通过硬验证；
  3. 本地 Web 完整展示四轮指标、失败诊断与每次 `Incumbent` 变化；
  4. 再接入真实 Agent CLI 与真实编译器/benchmark 跑通同链路（加速比以实测为准）。

### 标杆 B · 从同一检查点对比两版策略/Workflow（贯通调试、Workflow、Fork 与 RSI 底座）
- **流程**：`准备基线 IR → 有界 LoopNode(目标寻优) → 消费胜出产物`（以及验证“从 Loop 内第 1 轮步骤 `B` 完成后 Fork 修改步骤 `C`”）。
- **验收路径**：
  1. 在「准备基线完成」或「Loop 内阶段 `B` 完成」的静止检查点，通过本地 Web 发起隔离 Fork，挂载一份手写 `EvolutionProposal`（修改 Prompt、注入一条优化经验或微调阈值路由）；
  2. 调用模型前，Web 清晰展示前后 `CompiledEnvelope` Diff（精确指出哪条经验/指令/阈值发生变化）；
  3. 基线版与提案版在**完全相同的冻结输入、`evalSpecDigest` 与预算**下执行，产出带完整归因的 `EvalGate` 对比报告与 `accept / reject` 结论（允许提案变差被明确拒绝）；
  4. 尝试篡改已完成前缀定义时，`initFork` 明确拦截并报出不兼容位置；原 Run 的产物、分数与胜者零污染。
