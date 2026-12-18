# ADF（Agent Driver Framework）v1 架构概设与核心契约

> 历史设计：以下说明记录旧 Driver 时代的方案，不作为当前运行时或接口规格。
> 当前行为见[原生工作流架构](native-workflow.md)；旧版本复现见[固定归档](../engineering/legacy-archive.md)。

> **文档状态**：`Architecture Concept & Core Contract Baseline (v1.0)`  
> **适用范围**：ADF 仓库 单人单机、可嵌入的 Agent Driver 架构基准。
> **关联文档**：[产品蓝图](../prd/agent-driver-v1.md) · [Stage 1 Pure Kernel 详细规格](../design/stage1-kernel-spec.md)

---

## 1. 架构定位与五条设计铁律

ADF 的本质不是重型多人审批平台，而是一个**以纯函数内核为中心、单机嵌入式优先的 Agent Driver**：对外向编译器/研发工具提供「受控、可验证、可重放、可自演化」的 AI 能力驱动；对内保持严格分层，以便未来按需平滑长出分布式执行器或团队协作壳。

### 五条架构铁律
1. **严格三层单向解耦**：Pure Kernel（Layer 1）零业务、零 IO、零持久化、零时钟/随机数、零表达式解释；Runner & Capability Plugins（Layer 2）承担确定性纯编译 `compile` 与具体执行；Local Runtime & Host Bridge（Layer 3）承担 SQLite 单写者事务、内容寻址文件存储、进程组停机、stdio JSON-RPC 与 `localhost` Web 调试视图。
2. **Kernel 状态准入原则（防膨胀闸门）**：**仅当某个状态会让 `advance` 对当前或后续同一信号产生不同可观察调度结果（受理/拒绝、选优/退出、后继选择、待发意图）时，才进入 Pure Kernel；其余一律留在 Runtime 观测态**（能由事实推导的标签不重复存储）。
3. **纯结构化控制流（去回边化）**：每个 `GraphDef` 严格是**无环 DAG**；所有计划内重复（修复、根因定位、评审重做、目标寻优）统一由有界可嵌套 **`LoopNode`** 表达，利用每轮独立帧实现天然作用域隔离，彻底消灭平铺图回边与后缀截断复杂度。
4. **双一等公民同构设计（可调试性 × RSI）**：调试预览、静止检查点 Fork 与 RSI 提案对比复用同一套不可变证据链；坚守 **「`generatorEnvelopeDigest` 负责归因，`evalSpecDigest` 负责可比性」** 的科学评测铁律。
5. **单机可靠执行底线**：即使砍掉团队服务端，单机仍死守「单一写入者原子事务」「可靠子进程停止与每轮干净工作目录隔离」「不可变快照对象防 GC 保留」三条真底线。

---

## 2. 三层解耦架构总览

```mermaid
flowchart TB
    subgraph Host["外部宿主 / 交互入口"]
        Compiler["AI-Native 编译器 (Python / C++ / Rust 薄客户端)"]
        CLI["adf CLI"]
        Web["轻量本地 Web 调试视图 (127.0.0.1)"]
    end

    subgraph L3["Layer 3: Local Runtime & Host Bridge（单机本地运行时）"]
        RPC["stdio JSON-RPC 2.0 协议层 (握手 / 幂等键 / eventSeq 补读)"]
        Store["SQLite 单写者短事务 (events + 回执 + 意图) · 本地内容寻址存储 · Git 快照 Ref"]
        Exec["Local Process Runner (干净工作目录/worktree 隔离 · 进程组可靠停止 · 崩溃核对)"]
    end

    subgraph L2["Layer 2: Runner & Evaluator Plugins（可插拔能力层）"]
        P1["coding-agent (Codex 优先 / AGY)"]
        P2["evaluator / verifier (编译器校验 · benchmark · 确定性脚本)"]
        P3["builtin:router (进程内零子进程纯数据/阈值选路)"]
        P4["mock / replay-fixture"]
    end

    subgraph L1["Layer 1: Pure Agent Driver Kernel（@adf/kernel · 零依赖纯 TS）"]
        Val["DAG 校验 & 全路径交集数据流分析"]
        Adv["纯函数 advance / applyEvents / initRun / initFork"]
        Opt["LoopNode 迭代帧 · Candidate/EvaluationReport · 纯函数 Incumbent 选优"]
        RSI["Trajectory 投影"]
    end

    Compiler --> RPC
    CLI --> RPC
    Web --> RPC
    RPC --> Store
    Store --> Val
    Store --> Adv
    Store --> Exec
    Exec --> P1
    Exec --> P2
    Store --> P3
    Experiment["@adf/experiment · EvolutionProposal & EvalGate"]
    RPC --> Experiment
    Experiment --> L1
    L2 --> L1
```

---

## 3. 核心计算模型（极简正交原语）

### 3.1 纯无环 `GraphDef` + 4 个正交节点原语
顺序（DAG 边）+ 选择（穷尽 `switch(outcome)` 边）+ 有界迭代（可嵌套 `LoopNode`）构成完整结构化控制流：

1. **`ExecStepNode`（`kind: 'exec'`）**：由 Layer 2 Runner 编译并执行，创建执行型 `Attempt`。涵盖外部 Coding Agent、确定性 `Evaluator`/验证脚本，以及零子进程开销的进程内 `builtin:router`（用于参数/指标阈值等纯数据选路，**Pure Kernel 绝不读产物正文或解释表达式**）。
2. **`GateNode`（`kind: 'gate'`）**：单机轻量人工断点，**不创建执行型 `Attempt`、无需 `compile`**；进入时冻结输入并分配唯一 `gateInstanceId`，等待人工按 `(gateInstanceId, bindingDigest)` 决定继续（`pass`）或终止/驳回（`reject`）。
3. **`CallNode`（`kind: 'call'`）**：按 `graphDigest` 静态去重引用子图（禁止递归、嵌套深度 ≤ 3）；每次进入分配唯一 `frameInstanceId` 隔离重入；子图退出时经 `outputMaps` 将出口产物原样转发至父激活（保留原 `ArtifactRef` 身份与血缘）。
4. **`LoopNode`（`kind: 'loop'`）**：统一承载修复循环、问题定位收敛、审批重做与目标导向寻优（上层 `Search` 模板直接编译到此节点）：
   - **`body`**：指向子图 `graphDigest`（每轮分配全新隔离 `iterationFrameId`，天然隔离旧轮临时产物，无需平铺图后缀截断）；
   - **`budget`**：`{ maxIterations }`（严格正整数、含首轮；基础设施技术重试不占轮次）；
   - **`carry`**：类型化轮间传递映射（首轮种子 + 轮末输出 → 下轮输入，可为空、或显式传递驳回意见、失败诊断、累计假设、当前 `Incumbent`）；
   - **`termination`**：声明式早停 `stopOutcomes`（如 `passed`、`converged`、`target_met`）；
   - **`selection`**：有限的内置确定性归约策略：
     - `last_or_early_exit`（修复/定位/重做循环：早停交付该轮原件，耗尽按声明退出映射交付最终 `carry` 摘要或无解出口）；
     - `best_evaluated`（目标寻优循环：强制绑定 `EvaluationReport`、固定 `evalSpecDigest`、候选原始指针匹配与 `hardGatePassed === true`，纯函数推导 `Incumbent`，退出时显式转发胜者原始 `ArtifactRef` 与对应 `EvaluationReport` 引用）。

### 3.2 两个外部控制动作与执行型 `Attempt` 闭环
- **`abort_iteration(expectedIterationFrameId, feedback?)`**：可定向指向活跃调用链上**任意一层（含外层 Loop）**的当前轮次；封存该轮及所有后代、取消未启动执行、向运行中执行发一次 `stop`，在剩余预算内携带 `feedback` 开启下一轮（完美覆盖嵌套中段打断重来）。
- **`cancel(runId)`**：终止整个 Run；终态 Run 仍受理既有 `stopping → stopped` 以释放本地工作区写锁，但绝不唤醒任何新执行。
- **执行型 `Attempt` 状态模型**：准备期（`pending_compile` → `compile_failed` | `cancelled` | `waiting_write_lock` | `running`）+ 执行收尾五态（`running` → `succeeded` | `failed` | `stopping` → `stopped`）。
- **明确区分三类失败**：
  1. `Attempt.compile_failed`：ADF 编译 `CompiledEnvelope` 失败（零 `start` 意图）；
  2. **候选编译/硬验证失败**：`Evaluator` 正常执行并回报 `Attempt.succeeded` + `EvaluationReport(hardGatePassed: false)`，记该候选不合格，不破坏既有 `Incumbent`；
  3. 评测器/工具链基础设施故障：`Attempt.failed`，按独立技术重试处理，不污染候选质量记录。

### 3.3 静止阶段检查点与 Loop 内隔离 Fork
- 任意静止的串行阶段完成边界（含 `LoopNode` 内部各轮的阶段边界，排除在途写 Attempt）均可记录不可变 `RunCheckpoint`（基于 `sourceRunId + sourceEventSeq + sourceBundleDigest` 精确定位逻辑边界）。
- `initFork` 恢复完整嵌套帧栈、冻结绑定、下一步目标、已耗循环预算与既有 `Incumbent` 评测事实，校验草稿 Bundle 对已执行前缀的语义兼容性（允许改未执行的后续节点与阈值，拒绝静默篡改已执行前缀或破坏既有评分含义），分配全新 `runId` 并在隔离工作目录续测。

---

## 4. RSI 一等公民预埋架构（5 项最小核心契约）

1. **`EvaluationReport`（落盘事实）**：强绑定 `{ candidateRef, generatorEnvelopeDigest, evaluatorId, evalSpecDigest, hardGatePassed, metrics, objectiveScore?, diagnosticsRef? }`；搜索比较严格限定在同一 `evalSpecDigest` 内。
2. **结构化 `Trajectory` 投影**：直接从 `KernelEvent` 序列纯函数投影，不建第二套遥测库；清晰区分「验证失败」「人工打断」「有效评估但未改善」「基础设施重试」四类原因。
3. **版本化不可变资产引用（全演化面覆盖）**：Prompt、Skill、注入经验（`memories[]`）、工具权限、搜索超参全部以 `{ id, version, digest }` 显式进入 `CompiledEnvelope`（天然可预览 Diff 与归因），Workflow 拓扑以 `bundleDigest` 寻址。
4. **`EvolutionProposal` 交换契约（`@adf/experiment`）**：标准可序列化结构 `{ proposalId, baselineBundleDigest, proposedBundleDigest, targetChangeSummary, evidenceRunIds, evalSpecDigest }`。
5. **`EvalGate` 防回归对照契约（`@adf/experiment`）**：绑定冻结检查点/基准用例集、外部固定的 `evalSpecDigest`（**本次实验期间严禁提案顺手修改验收标准**）与判定规则，复用 `initFork` 跑通基线 vs 提案对照并输出可追溯的 `accept / reject` 结论。

---

## 5. 跨语言宿主嵌入协议与单机运行时边界（Stage 2～3）

### 5.1 stdio JSON-RPC 2.0 协议设计要点
- **调用粒度**：按「一次优化/驱动任务」建界（核心命令：`initialize` 握手、`run`、`inspect`、`events`、`preview`、`fork`、`abort_iteration`、`cancel`、`decide_gate`）。
- **传输约定**：UTF-8 单行 JSON 分帧；`stdout` 专用于协议帧，日志与诊断全部走 `stderr`；变更类命令强制携带幂等键（防 Fork 创建成功但回包丢失重试产生双 Run）；支持按 `eventSeq` 断线补读；大块源码/IR/二进制走本地内容寻址文件与摘要引用。
- **编译器接入验证前提（Stage 2 尽早实测）**：核实目标编译器能否将单次优化输入 IR 冻结导出、重启后验证器能否重新绑定、以及常驻子进程 + 文件引用的往返耗时是否落在宿主预算内。若实测证明强依赖 C++ 进程内不可导出的活 IR 指针或超延迟预算，再启动进程内适配器或 Rust/FFI 下沉。

### 5.2 单机本地运行时三条硬底线
1. **SQLite 单写者原子提交**：命令回执、事件批次与待执行意图同事务提交；产物先写入不可变存储并校验摘要，再提交引用事件；重启后先核对在途进程，结果未知时显式标待恢复。
2. **干净工作目录隔离与停写确认**：每轮从声明基线或指定候选创建独立构建目录 / `git worktree`（唯一分支名或 `detached HEAD`），防止上轮残留二进制被误测成下轮成绩；取消或打断后封死迟到回报，确认可写子进程组退出后再释放 `writeScope`。
3. **快照对象防 GC 保留**：在承诺可 Fork 保留期内固定内容存储对象或本地 Git ref，确保父 Run 清理工作目录后仍能按 digest 精确取回历史最优产物或发起 Fork。

---

## 6. 三阶段实施与分层冻结路线

| 阶段 | 核心交付物 | 验收与冻结口径 |
|---|---|---|
| **Stage 1 · 零依赖纯内核** | `packages/kernel` + `fixtures/` | 跑通纯 DAG + 嵌套 `LoopNode` + `EvaluationReport`/`Incumbent` 四轮寻优 + `abort_iteration`/`cancel` + Loop 内静止检查点 `initFork` + 菱形全路径交集静态校验 + 逐批重启等价性测试；**冻结纯内核调度与选优语义**。 |
| **Stage 2 · 单机调试闭环 + 编译器边界验证** | `packages/runtime`（SQLite + 内容存储 + 进程组停止 + `builtin:router`）+ `packages/protocol`（stdio JSON-RPC）+ `packages/cli` + 轻量 `localhost` Web + 1 个真实 Agent CLI & 编译器验证器 | 跑通免模型 `CompiledEnvelope` Diff、隔离 Fork 续测、崩溃恢复与停止核验；**拿 1 个真实 Python/C++/Rust 编译器 pass 实测 IR 导出与往返延迟**。 |
| **Stage 3 · 多语言互操作与 RSI 提案闭环** | Python / C++ / Rust 薄客户端协议互操作用例 + Codex & AGY 双适配器 + 手写 `EvolutionProposal`/`EvalGate` 跑通标杆 A & B | 跑通两大标杆端到端验收后，**冻结 v1 跨语言协议与插件/评测契约**。 |


### 跨平台架构约束

Kernel、Protocol、Plugin SDK 业务规则独立于操作系统；原生工具链发现、隔离能力探测及
Supervisor 由 Runtime 宿主层负责。Agent 的 Debug 隔离与 Candidate 的执行边界是不同
能力，均须真实可用才能启动相应执行。实际 Agent Debug backend 纳入冻结权限摘要；
工作区目录和环境变量净化不等价于 OS 隔离。Linux 开发支持不表示 Linux Agent 运行
安全验收已完成，具体支持状态、测试入口和工具链配置见
[Linux / macOS 兼容性](../engineering/linux-compatibility.md)。
