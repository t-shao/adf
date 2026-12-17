# Unisolated 部署（`unisolated`）

> Archive: this mode belongs to the legacy Driver. The native v1 entry does not accept it. Run these instructions only from the [pinned archive](legacy-archive.md).


## 何时使用

客户宿主无法满足任何真实隔离后端（内核 < 6.2 无 Landlock、容器屏蔽 `/proc` 使
Bubblewrap 无法建立视图），且客户在**明确知悉风险**后同意放弃 OS 隔离，以换取
全部功能：Codex / AGY 真实 Agent 执行、Candidate 编译与评估（C1–C4）。

`unisolated` 是 owner 显式签署同意的**一等部署模式**，不是能力预检失败后的自动降级：

- `pnpm isolation`、`pnpm test`、`pnpm test:candidate` 的行为完全不变，在无隔离能力的宿主上照旧失败；
- 未提供有效 `consent.json` 时，policy 加载即失败；
- 所有产物带 `isolationLimits`，隔离预检仍如实报告 `available: false`。

## 失去的保证（逐条）

| 保证 | unisolated 下的实际状态 |
|---|---|
| Agent 文件系统边界 | **无**。Codex / AGY 以 Driver OS 用户身份运行，可读写该用户可达的一切：`dataDir`（CAS、其他 Run 的产物）、宿主 home、SSH key、token、宿主管理 socket |
| `protectedPrefixes`（监督器文件、私有根） | **不再强制**。它们原本只靠 mount view 不可见；现在只是约定 |
| Candidate 读写/网络边界 | **无**。模型生成的代码（C++ 源码等）在宿主上直接编译与执行，可写任意路径、可外联、可持久化 |
| Landlock / namespace / cap-drop / `die-with-parent` | 均不使用 |
| Benchmark 与验收证据 | **不可用**。任何结论不得与隔离基线比较，也不构成 12 项系统验收；`compare` 在隔离等级不一致时直接返回 `isolation_mismatch`，不产出裁决 |
| 数据目录复用 | **一个 dataDir 一个部署**。首次成为 owner 时写入 `deployment.json`；`unisolated` 与 `standard` / `trusted-only` 互相打开一律 `deployment_mismatch` 拒绝 |

仍然保留（与内核隔离无关的部分）：

- 每次 Attempt 独立的 workspace 与 managed 目录布局，环境变量清理，进程监督与停止证明；
- Candidate 由独立 `candidate-passthrough` 入口启动：构建目录规范化并作为 cwd、可执行文件在固定
  `PATH` 中解析、环境从零重建（固定 `PATH`/`HOME`/`TMPDIR`/`XDG_CONFIG_HOME`/`LANG`，不继承
  `ADF_*` 与凭据）、基础设施失败用 125 与候选失败区分；
- 产物校验、归因、CAS、RPC/NDJSON 契约、预览确认与信封冻结全部照常；
- 部署标记：`initialize` 返回 `deployment: "unisolated"`，HTTP 头 `X-ADF-Deployment: unisolated`，
  Envelope 记录 `agentIsolation: "none"` / `candidateIsolation: "none"` 与
  `isolationLimits: "no-os-isolation"`。

## 启用步骤

1. 读取本机同意参数（只打印，不启用任何东西）：
   ```sh
   pnpm isolation   # 输出 unisolatedConsent.riskTextVersion 与 unisolatedConsent.hostFingerprint
   ```
2. 在 policy 同目录写 `policy.json` 与 `consent.json`（两者 `chmod 600`）：
   ```json
   { "deployment": "unisolated", "trustedExecution": [ ... ] }
   ```
   ```json
   {
     "scope": ["agent", "candidate"],
     "operator": "<负责人>",
     "riskTextVersion": "<上一步输出>",
     "hostFingerprint": "<上一步输出>",
     "acceptedAt": "2026-12-09T00:00:00Z"
   }
   ```
   `scope` 可只写 `["agent"]` 或只写 `["candidate"]`：未列出的能力仍按原规则拒绝
   （`Unisolated deployment does not approve ...`），不会自动回落到沙箱预检。
3. 启动（`web` 会把 policy 与 consent 一起快照给子进程）：
   ```sh
   node packages/cli/dist-archive/legacy-bin.js serve-stdio --data-dir ./unisolated-data \
     --policy ./policy.json --codex-executable /path/to/codex
   ```

## 部署纪律（不属于代码强制，但必须遵守，否则风险不可接受）

- **专用非 root 执行账户**，且该账户**不可读任何凭据**：`~/.ssh`、`~/.aws`、`~/.codex/auth.json`、
  云 token、kubectl/docker 配置、其他项目数据一律不得可读；
- **独占 dataDir**，不与其他信任域共享；数据目录内的一切（包含其他 Run 的模型输出）视为可能被篡改；
- **一个 dataDir 只用于一个部署**：切换 `standard` / `trusted-only` / `unisolated` 请新建 dataDir，
  避免隔离证据与无隔离证据混在同一份历史中；
- 宿主机不得承载暴露特权的服务或 IPC（尤其不得挂载容器管理 socket 给该账户）；
- 需要撤销时删除 `consent.json` 即恢复拒绝，无需重装；风险文案变更会使旧同意自动失效。

## 与仓库隔离铁律的关系

`AGENTS.md` 的隔离约定适用于 `standard` 部署与全部验收路径。`unisolated` 是**独立部署**，
不是 `standard` 的降级后端：`backend: 'none'` 从不冒充 `bubblewrap` / `seatbelt` /
`bubblewrap-landlock`，能力预检如实报告 `available: false`，`pnpm test` 与
`pnpm test:candidate` 在无隔离能力的宿主上必须继续失败。可审计性由四件事保证：

1. `consent.json` 绑定能力范围、风险文案摘要与宿主指纹；
2. `deployment.json` 把 dataDir 与部署绑定，禁止隔离证据混用；
3. 每个 Envelope 与 `initialize` 都标注 `none` 与 `isolationLimits`；
4. `compare` 在隔离等级不一致时返回 `isolation_mismatch`。

## Candidate 退出码契约

`candidate-passthrough` 与沙箱 runner 保持一致：`0` 成功，普通失败保留候选退出码，
候选被信号终止（`SIGSEGV`、`SIGABRT`、`SIGTERM` 等）返回 `64`（候选失败），
只有真正的设置失败返回 `125`。verifier 把 `125` 视为「隔离不可用」并抛基础设施异常，
因此崩溃的候选必须走正确性门禁，而不是中断整轮评估。

## 撤销

## 与 `trusted-only` 的区别

| | `trusted-only` | `unisolated` |
|---|---|---|
| 可运行内容 | 已批准 Bundle 的固定 `/bin/cp`、`/bin/test` | 全部：Codex、AGY、Candidate 编译/执行、shell-evaluator |
| OS 沙箱 | 无 | 无 |
| 同意粒度 | Bundle/节点摘要白名单（`trustedBundles`、`trustedExecution`） | 能力范围（`agent`、`candidate`）+ 风险文案版本 + 宿主指纹 |
| 典型用途 | 受限宿主上的确定性数据处理 | 受限宿主上跑完整优化/评估闭环 |
