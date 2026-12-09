# ADF（Agent Driver Framework）Stage 3 多语言互操作、双适配器与本地 Studio 详细设计规格

> **文档状态**：`Stage 3 Detailed Specification (v1.0 · Route B · Council-Reviewed & User-Confirmed)`  
> **适用范围**：`clients/{python,cpp,rust}`、`@adf/runtime`（主机策略入口、`agy@1`、受控 `compare` 增强）、`@adf/cli`（YAML 模板层、人类可读 CLI、升级版零构建本地 Web Studio）与 `benchmarks/`（标杆 A & B 端到端验收）；验收全通过后正式冻结 **ADF v1 跨语言协议与插件/评测契约**。  
> **上游基准**：[产品蓝图](../prd/agent-driver-v1.md) · [架构概设](../architecture/agent-driver-v1.md) · [Stage 1 Pure Kernel 规格](./stage1-kernel-spec.md) · [Stage 2 运行时规格](./stage2-runtime-spec.md) · [编码与可读性规范](../engineering/coding-standards.md)


---

## 1. 目标、硬约束与已确认决策

Stage 3 采用 **路线 B** 分两段交付，再统一冻结 v1：
- **Stage 3A（公开入口打通 + 三语言互通 + `agy@1` + 标杆 A/B 验收）**：让 Python / C++ / Rust 三种宿主真正通过同一 `adf.rpc/v1` 协议驱动本地 Driver，补齐 `agy@1` 适配器并使标杆 A、B 全部从正式公开入口（stdio / CLI / Web）端到端通过。
- **Stage 3B（轻量友好用户入口）**：在不新增 Kernel 状态、不新增 SQLite 表、不新增 RPC 方法、不引入重型前端构建链的前提下，补齐 **YAML 声明式模板 CLI** 与 **零构建升级版 Web Studio**，让单人日常使用全程无需手写底层 `GraphBundle` JSON，并用真实人机交互验证协议顺手度后完成 v1 冻结。

### 1.1 五条硬约束
1. **`@adf/kernel` 零改动冻结**：严格保持零外部运行时依赖（`dependencies: {}`，严禁 `node:*`、`Date.now()`、`Math.random()`、全局 `crypto`），不改动 Stage 1 调度与 `Incumbent` 选优语义。
2. **零新增持久化表、零新增 RPC 方法**：复用 Stage 2 的 6 张 SQLite 表、CAS 内容库与 `adf.rpc/v1` 既有方法集（`initialize`、`blob.put/get`、`run`、`fork`、`inspect`、`events`、`preview`、`compare`、`submit`、`retry_step`、`decide_gate`、`abort_iteration`、`cancel`、`recheck_recovery`）。
3. **信任边界单向收口**：Debug 执行策略（`trustedExecution`）、受信工具路径（`trustedCodexExecutables`、`trustedAgyExecutables`）、只读白名单与按 adapter 隔离的凭据，**仅能由本机单写者 Driver 启动时的宿主配置授予**；浏览器请求、模板参数、草稿 Bundle、提案正文与后续接入的代理客户端一律不得自行提权。
4. **单人单机边界不漂移**：继续坚持本地 `127.0.0.1` 单用户调试形态，不引入多用户鉴权、远端 Daemon、重型前端 SPA 构建链或自动改写 Meta-Agent。
5. **诚实验收、禁止模拟替代实测**：三语言互操作须在本机安装 `rustup`（`rustc` / `cargo`）后由 Python / C++ / Rust 全部对真实 `adf serve-stdio` 实跑；真实 Agent 验收须保留脱敏实测证据。

### 1.2 已确认的四项产品与范围决策
| 决策项 | 已确认方案 |
|---|---|
| **Rust 工具链与冻结口径** | 本机安装 `rustup`（`rustc` / `cargo`），Python / C++ / Rust 全部实跑统一互操作矩阵后冻结 v1。 |
| **真实 Agent CLI 验收** | 离线确定性测试（Fake CLI）全覆盖 `codex@1` 与 `agy@1`；真实 CLI 由 **Codex** 跑通标杆 A 多轮寻优，**AGY**（`正确配置的 AGY executable`）跑通至少一次真实隔离生成 + 独立硬验证闭环并留脱敏证据。 |
| **标杆 B 检查点与提案归因** | 受控 `EvalGate` 对比同时支持 **位置①（进入 Loop 前，`prepare_baseline` 刚完成）** 与 **位置②（Loop 内第 1 轮步骤 B 完成后）**；完整 `EvolutionProposal` 存入现有 CAS 并将其摘要绑定进 `ControlledExperimentSpec`，`compare` 严格核对左右分支 `bundleDigest` 与固定 `evalSpecDigest`，支持仅凭 `dataDir` 重启后完整追溯。 |
| **3B 模板格式与友好入口** | 面向人的模板配置**统一仅采用 YAML**（`adf.yaml`，严格 YAML 1.2 解析仅位于 `@adf/cli`）；机器接口（stdio RPC、canonical `WorkflowBundle`、`--json`、低级 `--bundle`）保持 JSON。内置 2 套模板（`compiler-opt`、`bug-triage`）+ 零构建升级版 Web Studio。 |

---

## 2. Stage 3A · 公开入口授权、多语言互操作、`agy@1` 与双标杆

### 2.1 公开入口的宿主策略与按 Adapter 隔离凭据（前置必做）

Stage 2C 中 `stage2c.test.ts` 是进程内直接构造 `DriverService` 并注入 `policy` / `debugCredentials`，而公开入口 `packages/runtime/src/stdio-entry.ts` 与 `adf web` 尚未暴露本机策略装配，导致真实用户从 `adf web` 无法对含外部评测器/Agent 的工作流执行受控 Debug Fork。

Stage 3A 补齐统一宿主配置装配（单写者启动时读取，只读不可被 RPC/Web 修改）：

1. **CLI / stdio / Web 共享的宿主启动选项**：
   - `--agy-executable <path>`（可重复，对应 `trustedAgyExecutables`）；
   - `--policy <path>`（兼容别名 `--policy-file <path>`，二者不可同时传入）：本机 JSON 策略文件，仅在获得单写者锁的 Driver 启动时读取；
   - Debug 凭据按 adapter 作用域独立配置（禁止把一个 provider 的凭据透传给其他外部节点）。
2. **收紧 `packages/runtime/src/execution/external.ts` 的凭据传递**：
   - 将 `debugCredentials` 升级为结构化按 adapter 分域（例如 `codex?: { CODEX_HOME?: string; OPENAI_API_KEY?: string }`、`agy?: { AGY_HOME?: string; ... }`），兼容既有测试调用形态；
   - 运行 `shell-exec@1` 或 `shell-evaluator@1` 时**零注入**任何 Coding Agent 凭据；
   - 运行 `codex@1` 时只注入 Codex 域凭据并隔离 `.adf-codex-home`；运行 `agy@1` 时只注入 AGY 域凭据并隔离 `.adf-agy-home`。
3. **验证要求**：必须存在从真实 `adf web` / `adf serve-stdio` 公开入口发起含 `shell-evaluator@1` 的 Debug Fork 并完成受控 `compare` 的端到端集成测试，同时验证无宿主策略授权时拒绝提权。

宿主 JSON 策略格式（摘要为示意值，实际须从已审查的节点和 verifier 内容计算）：

```json
{
  "trustedExecution": [
    {
      "runner": { "id": "shell-exec", "version": 1 },
      "nodeDigest": "<64 lowercase hex chars>"
    },
    {
      "runner": { "id": "shell-evaluator", "version": 1 },
      "nodeDigest": "<64 lowercase hex chars>"
    }
  ],
  "trustedEvaluators": ["<verifier script SHA-256>"],
  "debugCredentials": {
    "codex": { "OPENAI_API_KEY": "<local secret>" },
    "agy": { "AGY_HOME": "<local absolute path>" }
  }
}
```

- `nodeDigest = computeCanonicalDigest(execNode)`（完整节点，不是图摘要），精确绑定 runner、可执行文件、参数模板、输入输出端口及评测清单等配置，无通配提权。若多个图使用同一节点 ID，必须全部通过授权才允许执行。
- `trustedEvaluators` 可选；指定时额外核验冻结 manifest 的 `verifierDigest`。宿主只读根仍由既有 `--allow-read-root` 指定；策略文件应存于非 RPC 可读根的本机私有路径。
- 文件凭据必须按 adapter 分域并使用受支持的环境变量名。直接构造 `DriverOptions` 时的旧平铺凭据仅映射到 Codex；shell 执行器和评测器均不注入 Agent 凭据。内置 router 不启动外部命令，其编译信封使用同一稳定权限摘要以便受控对照。
- 公开入口策略切片仅传递 `--agy-executable` 至宿主 `trustedAgyExecutables`；AGY 适配器切片完成后，该选项由 `agy@1` 执行路径实际消费。


---

#### 2.1.1 宿主级 trusted-only 部署（Linux / macOS）

宿主策略可选 `"deployment": "trusted-only"`，并指定 `trustedBundles`（完整 Bundle
摘要数组）及既有 `trustedExecution`（完整 Exec 节点摘要数组）。省略 deployment 或设为
`"standard"` 保持原有行为；只有 trusted-only 接受 trustedBundles，空数组拒绝全部新工作流。

此部署允许已批准的 router 以及固定的数据文件复制/检查操作，不依赖 Agent/Candidate OS
隔离能力。Runtime 在 Production 和 Debug 的 run、fork、未来执行预览与后续执行前校验，
遍历所有图（含未执行分支）。Agent、Candidate/Evaluator、任意解释器及 Git 产物执行路径
不属于该部署，任何摘要授权都不能解除此限制。切换策略前检查未终结 Run 与持久化
outbox：若存在不符合新策略的工作流，拒绝启动且保留状态。终结 Run 的只读查询不受影响。
Profile 由数据目录的实际 owner 决定，RPC/Bundle 无权切换。参见
[宿主执行策略使用说明](../engineering/trusted-only-deployment.md)。


### 2.2 三语言薄客户端与统一互操作矩阵（`clients/{python,cpp,rust}`）

#### 目录布局与依赖原则
- `clients/python/`：标准库零外部依赖同步客户端模块 + 示例 + 互操作测试（提取并修复 `benchmarks/stage2a-compiler-host/rpc_client.py` 中硬编码 Node 路径、无界 `readline()` 和未解析 spill 的问题）。
- `clients/cpp/`：C++17 薄客户端（内置轻量化 `json.hpp` / `json.cpp`；macOS CommonCrypto / Linux libcrypto SHA-256，支持 `CXX`）+ 示例 + 互操作测试。
- `clients/rust/`：零外部 crate 依赖 Cargo crate（`Cargo.toml` 仅使用 Rust `std` 与 macOS CommonCrypto / Linux libcrypto，支持完全离线 `cargo test --offline` 编译运行）+ 示例 + 互操作测试。
- 注：协议与领域内核零依赖约束在 `@adf/kernel`；C++/Rust 客户侧通过零三方依赖实现支持完全离线构建与 CI 验证。

#### 最小统一客户端 API 契约
三种语言提供等价的极薄接口（不复刻 Kernel 领域状态机）：
- `connect(command, args, clientInfo, maxFrameBytes?)` → 启动或复用常驻 `adf serve-stdio` 并完成 `initialize` 握手，校验 `protocolVersion === 'adf.rpc/v1'` 与协商帧长；
- `call(method, params)` → 严格串行单在途请求，按 UTF-8 字节数（含 `\n`）校验收发帧长，保留结构化 `RpcError(code, message, data)`；
- `blob_put(bytes | path, expectedDigest?)` / `blob_get(digest, inlineBase64?)` → 支持内联与暂存文件，校验字节长度与 SHA-256 摘要，消费完后清理暂存文件；
- `resolve_spill(result)` → 自动透明处理整响应 `OversizedCasSpill` 与 `events` 中单条事件的 `OversizedCasSpill`；
- `events(runId, afterEventSeq, limit?, maxBytes?)` → 消费并校验成功后再推进客户端游标；
- `close()` → 干净关闭 stdin 并等待子进程退出。

#### 统一跨语言互操作测试矩阵（Python / C++ / Rust 均对真实 `adf serve-stdio` 实跑）
| 编号 | 互操作场景 | 必过断言 |
|---|---|---|
| `C1` | 握手与分帧 | 协议版本不兼容报错；协商小 `maxFrameBytes`；多字节 UTF-8 拆帧与连续帧；超限入站请求被拒且零副作用，下一合法帧仍可正常响应。 |
| `C2` | CAS 与溢出恢复 | `blob.put` / `blob.get` 内联与暂存文件往返；触发整页 `OversizedCasSpill` 与单条事件 `OversizedCasSpill` 均能经 `blob.get` 校验长度与 SHA-256 恢复、清理暂存文件后推进游标；断线重连按游标补读无遗漏。 |
| `C3` | 回包丢失幂等重试 | 模拟 `run` / `fork` 服务端提交成功后断连丢回包；重新握手并用同一 `idempotencyKey` 与相同参数重发，仅产生 1 个 Run；同键改参数返回冲突错误。 |
| `C4` | 完整控制流 | 通过 stdio 跑通 `run → inspect / events → preview → submit → fork → compare`，验证 `abort_iteration` 拒绝过期 `expectedIterationFrameId` 且只打断目标轮次，验证 `cancel` 终止整条 Run。 |

---

### 2.3 `agy@1` 适配器规格（与 `codex@1` 同级边界）

`agy@1` 作为独立插件注册在 Layer 2（`packages/runtime/src/plugins/agy.ts` + `packages/runtime/src/execution/agy-toolchain.ts`），与 `codex@1` 共享极薄的通用工具（受信可执行文件 realpath 解析、显式 `submit(expectedEnvelopeDigest)` 校验、结构化候选结果验证），不强行抽象重型基类。

#### 1. 探测、编译与信封冻结
- **受信路径解析**：由宿主配置 `trustedAgyExecutables`，解析真实路径（拒绝符号链接逃逸与未授权路径）。
- **免模型版本探测**：`preview` 最多调用受信二进制版本探测（零模型调用），将 `agyVersion`、`model`、`effort`、`mode`、受管 `settingsDigest`、`schemaDigest` 及有效权限边界冻结进 `CompiledEnvelope`。
- **显式激活门禁**：与 `codex@1` 一致，`activationMode: 'explicit'`，执行前必须通过 `submit(targetActivationId, expectedEnvelopeDigest)` 确认信封摘要无漂移。

#### 2. 非交互执行、隔离与长输出收集
- **命令行约定**（基于实测 `正确配置的 AGY executable --help`）：
  - 默认以非交互模式运行：`--print=<冻结 prompt> --output-format json --disable-slash-commands`（AGY 1.5.26 的 `--print` 接收字符串值，并非布尔开关），按节点配置附加 `--model`、`--effort`、`--mode`、`--print-timeout`、受管 `--settings <managed-file>` 及可选 `--json-schema <managed-file>`；
  - 首版**不开放任意 `--add-dir`**，输入资产统一经 CAS 物化至 attempt 工作区；
  - 隔离 `HOME` / 配置目录（`.adf-agy-home`），受控超时（默认 300s，`timeoutMs` 范围 1000–900000，CLI 使用带 `s` 后缀的 duration）。
- **跨平台 Debug 隔离底线**：
  - 仅 `--sandbox` 与工作目录不足以证明读写隔离；Debug 模式下须复用与 `codex@1` 同级的真实 OS 沙箱包装（`isolatedAgyCommand`），验证允许读根、工作区写边界与 AGY 专用隔离凭据；边界无法建立时直接拒绝执行，绝不静默降级为非隔离执行。Agent capability 预检独立于 Candidate；macOS 保留 Seatbelt，Linux 实现 rootless Bubblewrap 私有 namespace，后端在真正的可用性探针通过后选择。Linux 后端已在合格 Ubuntu 22.04 CI 完成真实宿主验收；其他宿主仍须预检。
- **完整输出捕获与崩溃恢复**：
  - 鉴于 `supervisor-worker.mjs` 仅保留 4096 字节 stdout 预览，`agy@1` **不得依赖 stdout 预览解析 JSON**，而必须由受管输出文件捕获完整 JSON（设字节上限，例如 4 MiB），`collectResult` 区分 CLI 外层结构与模型结构化输出，校验声明端口与候选文件后生成带父血缘的 `ArtifactRef`；
  - 崩溃恢复复用同一 `collectResult`。

#### AGY v1 配置及结果收集的实施约定

- `config` 接受 `executable`（绝对路径，或唯一宿主授权路径对应的 `agy`）、`instructions`、`promptRef`、`memories`、`inputFiles`、`outputSpecs`、`successOutcome`、`timeoutMs`、`model`、`effort`、`mode`、布尔型 `sandbox`（默认 true）及可选 JSON 对象 `jsonSchema`。不接受额外参数、环境变量或任意 settings 覆盖；首版受管 settings 为固定空 JSON 对象（可显式提供 `settings: {}`）。
- `outputSpecs[port]` 必须匹配节点声明的 `kind`（file/text/json）与 `schemaRef`，并二选一声明安全相对 `relativePath` 或 `fromResponse: true`（可选 `responseKey` 从结构化响应中取指定字段）。文件经 Runtime 路径校验进入 CAS；文本验证 UTF-8，JSON 验证语法；`jsonSchema` 作为冻结的 CLI 结构化输出约束实际传给 AGY。
- Debug 模式执行前复核 AGY 版本及宿主读根与确认信封一致；专属凭据仅从显式 AGY 域注入，`AGY_HOME` 中仅暂存已知认证文件，不复制任意用户配置。完成、取消、恢复后清理独立 home。
- 监督器将 stdout 通过管道限量写入 Attempt 内保留的 `.adf-agy-result.json`，上限 4 MiB，超限按失败处理。Debug 沙箱禁止 Agent 直接修改此文件及受管 settings/schema，stdout 预览仍仅为 4096 字节。正常执行及恢复均从该文件读取，不从预览解析结果。

#### 3. 测试与真实闭环验收
- **离线 Fake AGY 集成测试**：覆盖参数构造、版本冻结、超 4KB 长 JSON 输出收集、退出码 0 但结构非法拒绝、信封摘要漂移拒绝、取消/停写与崩溃恢复收集、凭据隔离（确认不含 `OPENAI_API_KEY` / `CODEX_HOME`）。
- **显式真实 AGY CLI 闭环脚本**（`benchmarks/stage3a-real-agy/`）：类似 `benchmarks/stage2c-real-codex/`，显式运行真实 `正确配置的 AGY executable` 在隔离边界下生成 1 次候选并经独立 `shell-evaluator@1`（`配置的 Clang -O2` + 16 项数值等价校验）验收，落盘脱敏证据 `evidence.redacted.json`。

---

### 2.4 标杆 A & 标杆 B 端到端公开入口验收

#### 标杆 A（编译器取回历史最优产物 + 跨进程重启恢复）
交付两条独立可复现验收链路（`benchmarks/stage3a-benchmark-a/` 与 `benchmarks/stage3a-benchmark-a-real/`）：
1. **固定夹具端到端验收（薄客户端 → 真实 `adf serve-stdio` + 真实 `clang++`）**：
   - 薄客户端通过 stdio 提交冻结 IR/源码、硬验证器与 4 轮预算；
   - 四轮结果精确匹配 PRD：`C1` 通过 `1.10×`（`Incumbent = C1`）→ `C2` 通过 `0.95×`（保持 `C1`）→ `C3` 通过 `1.35×`（`Incumbent = C3`）→ `C4` **候选编译失败**（`EvaluationReport(hardGatePassed: false)`，带可读诊断、无有效分，保持 `C3`）；
   - 搜索以 `budget_exhausted` 正常结束，返回 `bestCandidateRef = C3`（保留第 3 轮原始 `ArtifactRef` 与血缘）及 `bestReportRef`；
   - **彻底删除所有临时构建/工作区目录并终止原 Driver 进程**，由全新客户端进程重启 Driver，仅凭 `dataDir` 与 `runId` 调用 `inspect` + `blob.get` 取回 `C3` 原件，重新编译并通过冻结硬验证；
   - 同步验证 `adf web` 能准确展示四轮指标、失败诊断与两次 `Incumbent` 变化。
2. **真实 Agent 多轮寻优闭环（Codex + 真实 benchmark 耗时加速比）**：
   - 复用同一有界 `LoopNode`，由真实 `codex@1` 在隔离边界内多轮生成优化候选，由独立 harness 对冻结基线与候选实测编译/等价性/运行耗时并计算真实加速比，记录实际 `Incumbent` 与脱敏证据（不要求真实模型复现固定名次或固定倍数）。

#### 标杆 B（Workflow + 位置①/②双检查点受控对照 + CAS 提案归因）
1. **受控 `compare` 增强（`packages/runtime/src/compare.ts`，不改 Kernel，不增 SQLite 表）**：
   - **补齐位置①（进入 Loop 之前）检查点支持**：
     - 现有逻辑在检查点处于 Loop 内部（位置②）时，校验 `source` 与两侧 Fork 首事件中的唯一目标 Loop 起始预算一致；
     - 新增分支：当 `source` 在检查点尚未创建目标 Loop（`sourceLoops.length === 0` 且两侧 Fork 首事件均无目标 Loop 实例）时，核对两侧最终均恰好创建 1 个匹配的 `targetLoopNodeId` 实例、二者目标 Loop 初始预算（`maxIterations`）严格一致、各自首轮从第 1 轮起步且未继承旧 `Incumbent`；若不一致返回 `loop_budget_mismatch`。
   - **完整 `EvolutionProposal` 存 CAS 与严格归因校验**：
     - 扩展 `ControlledExperimentSpec`（纯 JSON 实验契约，存于 CAS），支持可选绑定 `proposalRef: { proposalId: string; blobDigest: string }`（`blobDigest` 指向已存入 CAS 的完整 `EvolutionProposal` JSON，随实验契约在 Fork 创建时一并 pin）；
     - 当实验绑定了提案时，`compare` 除既有 8 项检查外，额外从 CAS 读取并校验该 `EvolutionProposal`：
       1. `proposal.proposalId` 与 `proposalRef.proposalId` 及提案侧 Fork 首事件记录的 `proposalId` 一致；
       2. `proposal.baselineBundleDigest === left.facts.baseline.bundleDigest`；
       3. `proposal.proposedBundleDigest === right.facts.baseline.bundleDigest`；
       4. `proposal.evalSpecDigest === spec.evalGateSpec.evalSpecDigest`；
       5. 将 `proposalId` 和 `proposalDigest` 写入 `CompareResult.controlEvidence` 的提案归因证据，确保**仅凭 `dataDir` 重启后仍可从 `compare` 完整回溯提案正文**，且彻底杜绝“左右分支贴反”或“提案内容与实际运行不符”。提案读取失败、结构非法、ID 不匹配、评测摘要不匹配、左右 Bundle 摘要不匹配分别返回 `proposal_not_found`、`proposal_invalid`、`proposal_mismatch`、`proposal_eval_spec_mismatch`、`proposal_bundle_mismatch`。
2. **标杆 B 端到端公开入口验收路径**：
   - 运行完整三段式 Workflow：`prepare_baseline → LoopNode(A → B → C → Eval) → consume_winner`（断言 `consume_winner` 真实读到胜者原件）；
   - **路径 B1（位置②：Loop 第 1 轮步骤 B 完成后）**：经公开 CLI/Web 入口从该静止检查点创建原版基线 Fork 与仅修改步骤 C（Prompt / 经验 / 路由阈值）的提案 Fork；调用模型前验证 `CompiledEnvelope` 字段级 Diff；分别跑通可比较的 **`accept`**（改进提案）、**`reject`**（退化提案）及控制条件不匹配（`comparable: false`）；确认步骤 B 未重跑；
   - **路径 B2（位置①：`prepare_baseline` 刚完成、进入 Loop 前）**：从该检查点发起原版 vs 提案双 Fork 并通过 `compare` 产出有效 `EvalGate` verdict；
   - **防篡改与隔离断言**：尝试在草稿中修改已完成前缀（步骤 B 或 `prepare_baseline`），验证返回 `fork_prefix_incompatible` 并精确定位 `graphPath` 与 `nodeId`；核对父 Run 的事件头、产物、`Incumbent` 与工作区零污染，并对事件流做离线确定性重放一致性核验。

---

## 3. Stage 3B · 轻量友好用户入口（YAML 模板 CLI + 升级版零构建 Web Studio）

### 3.1 YAML 模板层与顺手 CLI（`@adf/cli`）

1. **严格 YAML 1.2 解析边界**：
   - 仅在 `packages/cli` 引入轻量、零传递依赖的标准 YAML 1.2 解析库（如 `yaml`），禁用重复 key 与自定义 tag；
   - 人类面向的模板配置文件**统一为 YAML**（默认文件名 `adf.yaml`）；内部通过共享纯函数 `expandTemplateConfig(yamlText)` 确定性展开为标准 `WorkflowBundle` 与 `RunParams`（CLI 与 Web 共用同一展开与校验器）。
   - 机器接口保留 JSON；CLI Run 默认 debug，仅主机显式传入 `--run-mode production` 才允许 production。模板与 Web RPC 均不能提升至 production。
2. **两套精选内置模板**：
   - **`compiler-opt`**（目标导向寻优模板）：复用 `prepare_baseline → Loop(agent/generator → evaluator) → consume_winner` 骨架，用户只需在 YAML 中填写仓库/基线输入、优化 Prompt、经验条目（`memories`）、最大轮数、评测命令与指标目标方向。
   - **`bug-triage`**（个人研发 / 问题排查模板）：`reproduce → diagnose → Human Gate（人工查看冻结诊断后选择放行或打回）→ fix & verify` 循环，覆盖日常个人研发流。
3. **新增与优化的 CLI 体验**：
   - `adf init <compiler-opt|bug-triage> [--out adf.yaml]`：生成带清晰中文/英文注释、可直接编辑的 YAML 模板文件；
   - `adf run <adf.yaml>`：自动识别模板 YAML（校验、物化必要输入至 CAS、展开 `WorkflowBundle` 并调用标准 `run` RPC）；
   - **人类可读默认输出**：`run` / `inspect` / `compare` / `fork` 默认以简洁清晰的终端摘要呈现（Run ID、状态、等待原因、下一步可执行命令、轮次指标表与 `Incumbent` / `EvalGate` 结论），加上 `--json` 仍输出完整原始 JSON；
   - `adf web [--open]`：启动本地 Web Studio 并打印带会话令牌的本地访问入口，支持 `--open` 自动唤起系统默认浏览器。

---

### 3.2 升级版零构建 Web Studio（`packages/cli/src/web/`）

继续坚持 **零前端构建工具链（原生 HTML/CSS/ESM）** 与 **既有安全边界**（仅监听 `127.0.0.1`、强制 `Host`、精确 `Origin`、`X-ADF-Session-Token`、严格 CSP 与敏感信息脱敏），不新增 RPC 方法、不新增 SQLite 表：

| 模块 | Stage 3B 升级能力 | 底层实现（零新增 RPC） |
|---|---|---|
| **01 · 模板启动向导** | 首屏选择 `compiler-opt` 或 `bug-triage`，可视化填写输入、预算、Prompt/经验/评测参数（支持导入/导出 YAML），点击直接启动 Run。 | Web 服务端调用与 CLI 共用的 `expandTemplateConfig`，再调用现有 `DriverService.run`。 |
| **02 · 运行列表与实时观测** | 左侧/顶部清晰列表（状态、模式、轮次、`Incumbent` 摘要与筛选）；主视图结构化展示轮次指标趋势/对比表、每次换优标记与限长脱敏诊断正文预览（保留鉴权原文下载）。 | 复用现有 `inspect({})`、`events` 轮询并补齐 `hasMore` 连续追页、无事件变化时对运行中或未终止的执行每约 5 秒重新 inspect（包括 needs_recovery）；诊断预览复用 `blob.get` 后按安全上限脱敏截断。 |
| **03 · 无手写 JSON 的检查点编辑与 Diff** | 选中静止检查点后，表单化展示可编辑的**未来节点** Prompt、注入经验（`memories[]`）与路由阈值（明确区分“未来路由阈值”与“已冻结的评测门槛”）；实时生成 `draftBundle` 与可导出 `EvolutionProposal`，先展示字段级 `CompiledEnvelope` Diff（未就绪输入诚实标注 `pending_bindings`）。 | **关键安全设计**：Web 服务端先通过 `events(afterEventSeq=0, limit=1)` 读取**脱敏前**的 `RunInitialized.bundle` 原件（处理 CAS spill），仅把脱敏/受控可编辑字段发给浏览器；收到表单编辑意图后在服务端对原件打补丁、调用 `@adf/kernel` 既有摘要函数自内向外重算子图与 `bundleDigest`，再调用 `preview` / `fork`，绝不拿浏览器脱敏文本回算摘要。 |
| **04 · 一键受控对照与结论卡片** | 在检查点一键冻结实验契约（含 CAS 中的完整 `EvolutionProposal`）、使用确定性 Run ID 分别创建基线 Fork 与提案 Fork（先检查是否存在，通过单 Run 的 inspect 可选字段 experimentSpecDigest 复用已冻结且匹配检查点与提案的实验契约，未创建侧使用新的幂等键以支持主机重新授权；生成器权限仅根据检查点事件前缀或检查点预览确定）；非评测工作流也支持单独 debug Fork，对照结果以清晰卡片展示 `accept / reject / 不可比较原因`、双侧胜者指标与提案变更摘要。 | 复用现有 `fork` + `compare` 与既有 Gate / `abort_iteration` / `cancel` 控件。 |

Web 启动时一次性读取主机策略 JSON，验证后将同一份临时文件（0600）交给 Driver，初始化后删除。若附着外部已有 Owner，响应头 `X-ADF-Policy-Synced: false` 明确表示无法确认外部凭据与本地脱敏策略一致；通用凭据格式仍会脱敏。Driver 的 debugCredentials 仅经隔离执行环境传入适配器，不写入信封；适配器输出可能含凭据，鉴权原文下载仍保留。YAML 导入导出在结构化对象上脱敏，只有真实路径位于主机 allowReadRoots 内的输入/评测资产路径可以保留；Driver 在实际导入时再次独立鉴权。模板 YAML 导入与导出使用相同的大小限制：UTF-8 YAML 不超过 2 MiB（2 × 1024 × 1024 字节），序列化后的 JSON 导入请求体（`{"yaml": ...}`）不超过 4 MiB（4 × 1024 × 1024 字节）；浏览器文件选择器与服务端 API 均执行该限制，超过任一限制即拒绝。

---

## 4. v1 跨语言协议与插件/评测契约冻结清单

当 Stage 3A 与 Stage 3B 全部完成并通过独立验证后，在 `docs/design/v1-contract-freeze.md`（或更新架构总览状态）正式冻结以下契约：
1. **线协议冻结（`adf.rpc/v1`）**：NDJSON UTF-8 字节分帧、`OversizedCasSpill` 溢出语义、15 个标准 RPC 方法签名与错误码区间、幂等键冲突语义；经 Python / C++ / Rust 三语言实跑矩阵验证。
2. **内核 IR 与评测契约冻结（`wf.ir/v1`）**：`WorkflowBundle`、`CompiledEnvelope`、`EvaluationReport`、`Trajectory`、`EvolutionProposal`、`EvalGateSpec` / `EvalGateVerdict` 的 canonical JSON 与摘要口径。
3. **插件边界冻结（`@adf/plugin-sdk`）**：`RunnerPlugin`（`compile` / `execute` / `collectResult`）、`builtin:router@1`、`shell-exec@1`、`shell-evaluator@1`、`codex@1`、`agy@1` 的隔离、显式激活与恢复契约。

---

## 5. 实施切片与验收门禁

为控制每次变更半径，按 5 个可独立验证与提交的切片推进，每切片均执行 `pnpm check`、`pnpm typecheck`、`pnpm build`、`pnpm test` 与关键切片的独立 `codex_verify`：

| 切片 | 内容 | 核心验收标准 |
|---|---|---|
| **3A-1 · 公开入口策略 + `agy@1`** | 打通 `stdio-entry` / CLI / Web 宿主策略与按 adapter 隔离的凭据；实现 `agy@1` 插件、macOS Debug 隔离与尝试私有长输出采集；补齐 Fake AGY 集成测试 + 真实 AGY 闭环脚本。 | 公开 `adf web` / `stdio` 可运行受信外部节点 Fork；Fake AGY 全绿；真实 `正确配置的 AGY executable` 闭环产出脱敏证据并通过 16 项硬验证。 |
| **3A-2 · 三语言薄客户端互通** | 本机安装 `rustup`；交付 `clients/{python,cpp,rust}` 与共享互操作矩阵套件（`C1`–`C4`）。 | Python、C++、Rust 全部对真实 `adf serve-stdio` 跑通 `C1`–`C4`（含 spill、幂等重试、控制流）。 |
| **3A-3 · 标杆 A & B 完整公开入口验收** | 补齐 `compare.ts` 位置①检查点支持与 CAS `EvolutionProposal` 严格归因校验；交付标杆 A（固定夹具跨重启 + 真实 Codex 多轮）与标杆 B（位置①+②双检查点 `accept/reject` + 前缀篡改 + 零污染）端到端验收。 | 标杆 A & B 全部从公开入口跑通；删除构建目录并重启 Driver 后取回 C3 重验通过；提案可重启追溯。 |
| **3B-1 · YAML 模板层与顺手 CLI** | 在 `@adf/cli` 引入严格 YAML 1.2 模板展开器、`compiler-opt` / `bug-triage` 两套内置模板、`adf init`、人类可读输出与 `adf web --open`。 | 从零执行 `adf init` → 编辑 YAML → `adf run` → `adf inspect` 全程无需手写底层 JSON；`@adf/kernel` 仍保持零外部依赖。 |
| **3B-2 · 升级版零构建 Web Studio & v1 冻结** | 升级 Web Studio（模板启动向导、服务端原件表单编辑、一键双 Fork 对照与 verdict 卡片、`hasMore` 追页与诊断预览）；用 Web Studio 端到端重验标杆 A/B；冻结 v1 契约文档并做全量独立 `codex_verify`。 | 用户在 Web Studio 完成一次“启动 → 观察 → 检查点改 Prompt/经验 → 预览 Diff → 受控对照看结论”全程零粘贴 JSON；全量门禁与独立 `codex_verify` 通过。 |

### 5.1 Stage 3B-1 YAML 配置与 CLI 实施约定

- 共享入口为 `@adf/cli` 的 `parseTemplateYaml`、`renderTemplateYaml` 和
  `expandTemplateConfig`。配置使用 `template` 选择骨架，`input: {text: ...}`
  或 `input: {path: ...}` 声明入口产物，`budget.maxIterations` 为正整数。
  `expandTemplateConfig` 接受 YAML 文本或 JSON 形状的配置对象；本地文件必须经调用者显式提供的
  `readFile` 解析器取得字节（CLI 相对于 YAML 文件目录解析；未来 Web 不得直接读取浏览器指定的宿主路径）。
  返回 canonical `bundle`、`entryArtifacts`、`parameters`、`runMode`、
  `templateId`、`editableNodes` 和待上传的 `blobs`（带内容摘要及字节），以及每个显式路径声明对应的 `localFiles`。
- `compiler-opt` 的 `generator` 支持 `codex`、`agy` 或 `shell-exec`。
  Agent 的 Prompt / memories 独立存入 CAS，且须经已有 preview/submit 显式确认；
  shell runner 使用 `command: {executable, args}`，参数中支持已有
  `{{input.baseline}}`、`{{output.candidate}}` 等占位符，不经 shell 拼接。
  `evalSpec` 中的 verifier/testSet/referenceOutput 同样接受 text/path，
  独立冻结 canonical manifest；`routerThreshold` 可选，经过硬门通过后才执行路由，
  不修改固定评测口径。内置的 verifier 是说明性样例，实际优化须替换为独立编译、正确性与评分脚本。
- `bug-triage` 的 reproduce/verify 使用显式 command，diagnose/fix 同样支持 Agent 或 shell runner；
  Gate 审批冻结诊断，拒绝直接退出；verify 退出码 0 提前结束，非零正常续轮直至预算耗尽。
- `adf init <template> [--out PATH] [--force]` 不覆盖已有文件，除非显式指定 force。
  `adf run <PATH.yaml>`（或 `--config PATH`）默认生成 Run ID、幂等键及 debug 模式，
  未指定 `--run-id` 时，若显式传入 `--idempotency-key`，则由该键确定性派生 Run ID；
  同一键重试相同请求返回原结果，修改请求内容则报告 `idempotency_conflict`；未指定两者时仍生成随机 UUID。
  所有资产经现有 blob.put 验证后再提交 run；不把 YAML 字段转换为 Driver 启动授权。
  `--policy`、`--repo`、只读根和 Agent 可执行路径仍由宿主提供，
  策略须由宿主审查展开后的节点及 verifier 摘要后独立授予，不能由 YAML 自动生成信任。
  `--wait` 用于人类摘要轮询当前 Run 直至终态或静止检查点（最多约 60 秒）；
  默认展示即时 inspection，`--json` 保持原 RPC result 及 spill 恢复口径。
  `adf web --open` 只使用现有 fragment token URL，不改变 Web API 鉴权。
- 3B-1 不宣告 v1 冻结；冻结仍须等 3B-2 完成并通过第 4 节清单。


### 跨平台 Agent 权限冻结与兼容性

Codex 与 AGY Debug 编译信封的对应 adapter `toolPermissions.isolation` 字段记录实际
Agent 后端标识（当前 `seatbelt`）；权限摘要包含该标识。启动时重新预检并核对已确认
的标识，缺失或发生漂移时拒绝启动，需要重新预览确认。Studio 优先采用 owner 编译
信封或历史证据，未获得证据的附着会话不能猜测 Debug Agent 的隔离能力。Production
Codex 既有权限结构不变；AGY 的 Production 权限仍为 `attempt-workspace`，不得将其理解为
真实 Debug OS 隔离。

薄客户端使用系统 SHA-256 实现，不增加在线依赖；Linux C++ 写入断开的管道按线程屏蔽和
消费本次 SIGPIPE，不更改宿主进程全局信号处置。完整 C1–C4 继续使用真实 Driver 入口，
其中 C4 必须预检真实候选隔离；portable 签名与传输测试 C1–C3 不宣称 C4 通过。


### Linux Debug Agent 控制面分离（目标 B）

Linux Bubblewrap 后端的冻结 adapter 权限标识为 bubblewrap，不等于可移植夹具标识。
Runtime 保留持久 executions.workspace_path 为逻辑尝试根；Agent 可见工作区是
其 .adf-agent-work 子目录。监督器身份、锁、proof、日志和 AGY 原始 stdout 位于
宿主尝试根，绝不绑定给 Agent；AGY settings/schema 用只读绑定。可信插件通过宿主
专用 managedWorkspaceDir 读取捕获结果，外部 Agent 不接收该控制路径。
恢复与凭据清理依据已冻结后端定位目录，不根据当前平台猜测。宽泛的、与数据目录或
凭据源重叠的额外读根拒绝。Agent 仍具有既有模型网络权限；版本探针禁网；
候选则始终独立网络 namespace。部署必须使用专用执行账户/宿主及受信系统工具。
Linux 真实宿主验收证据、支持条件与持续门禁详见
[Linux isolation acceptance](../engineering/linux-isolation-acceptance.md)。
