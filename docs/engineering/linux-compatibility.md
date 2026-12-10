# Linux / macOS 开发与运行兼容性

## 当前支持层级

| 能力 | macOS | Linux（具备 Bubblewrap + Landlock ABI ≥ 3） | 受限 Linux 云环境 |
|---|---|---|---|
| 格式、类型检查、构建、纯 Kernel / Protocol / SDK | 支持 | 支持 | 支持 |
| Portable 离线业务测试 | 支持 | 支持 | 支持 |
| Shell Evaluator 真实候选隔离 | Seatbelt | Bubblewrap + Landlock（Ubuntu 22.04 CI 已验收） | 系统调用不支持时拒绝 |
| Codex / AGY Debug 真实 Agent 隔离 | Seatbelt（CI 已验收） | Bubblewrap（Ubuntu 22.04 CI 已验收） | 拒绝 |
| 三语言客户端 | C1–C4 需候选隔离 | C1–C4 需候选隔离 | C1–C3；C4 需候选隔离 |

此表描述实现与运行前置条件。已在合格 Ubuntu 22.04 CI 与 macOS 15 CI 通过完整 System
474/474 及三语言 C1–C4；每个其他宿主仍须独立通过预检，未检测环境不视为已验收。
在现有云环境，真实 Candidate probe 输出 Landlock syscall `Function not implemented`；
Bubblewrap 的基础能力检查也因 UID 映射不可用而失败。不得通过关闭隔离、改变运行
策略或扩大宿主权限来规避该前置条件。

## macOS 严格 Candidate 的 Xcode 工具链

GitHub-hosted macOS 镜像的 Xcode.app 默认路径可能是版本化安装目录的软链接。
严格 Seatbelt 已经允许固定系统 Xcode / 官方 Command Line Tools 目录，禁止通过
软链接自动扩大读取范围。Candidate 仅选用真实路径与既有许可路径完全一致的工具链；
若固定 Xcode 路径为版本化别名，则使用已安装的官方 Command Line Tools。
如果没有可用的受支持工具链，仍保持原有隔离边界并拒绝无法执行的操作。

macOS System CI 在运行测试前选用镜像内预装的官方 CLT，使宿主工具版本探测、
Production 编译和严格 Debug 编译使用受支持的同一工具链。不增加 Seatbelt 读写、
网络权限或候选环境变量授权。既有严格 Candidate 系统用例新增实际 C++ 编译、
链接及运行断言；Benchmark A 在评价候选前先验证冻结的 baseline 可编译及运行，
宿主工具链故障作为基础设施失败，而不是错误地给所有候选生成负评估报告。

## 受限 Docker / Linux 的 unisolated 部署（显式同意）

当宿主既不满足 Bubblewrap 视图（容器屏蔽 `/proc`）也没有 Landlock（内核 < 6.2），而客户在
明确知悉风险后同意放弃 OS 隔离时，可由 owner 签署 `consent.json` 选择 `unisolated` 部署，
以换取全部功能（Codex / AGY 真实执行、Candidate 编译与评估）。该部署没有文件系统边界、
没有 Candidate 读写/网络边界，其结论不得作为隔离证据，也不能与隔离基线比较。
详见 [Unisolated 部署](unisolated-deployment.md)。该部署不属于任何隔离后端：`backend: 'none'`
不得视为 `bubblewrap` / `seatbelt` 的替代，`pnpm test` 与 `pnpm test:candidate` 在无隔离能力的宿主上
照旧失败，`compare` 在隔离等级不一致时返回 `isolation_mismatch`，一个 dataDir 只能属于一个部署。

## 受限 Docker / Linux 的简化宿主执行策略

需要在没有 Bubblewrap/Landlock 的宿主执行确定性数据工作流时，可启用
[trusted-only 部署](trusted-only-deployment.md)（独立的宿主策略，不是 Agent/Candidate 的
隔离降级或测试免除）。标准部署、Portable 测试和 12 项真实系统测试的验收条件保持不变。

## 开发工具链

- Node.js ≥ 22（CI 固定 24.22.3）、pnpm 使用 `package.json` 的 `packageManager` 版本；
  C++17 编译器、Clang（编译器 Benchmark）、Python 3、Git、Make；Rust 客户端需要支持
  Cargo.lock v4 的稳定 Rust 工具链（CI 固定 1.100.1）。Linux C++ / Rust 客户端使用系统 OpenSSL libcrypto
  （如 Ubuntu 的 `libssl-dev`）；macOS 保留 CommonCrypto。客户端不新增在线 Cargo 依赖。
- `CXX`：原生 Runtime 构建和 C++ 客户端编译器；未设置时使用系统 C++ 工具。
- `ADF_TEST_CXX`：测试和 Benchmark 编译器，优先于 `CXX`，默认 `clang++`。
- `ADF_PYTHON`：测试、Benchmark、生成 CLI 模板时的 Python 解释器，默认 `python3`。
- `ADF_NODE_INCLUDE_DIR`：与 Node 运行时版本一致的原生头文件目录（包含 `node_api.h`）。
  默认使用 Node 可执行文件相邻的 `../include/node`。
- 配置工具可使用绝对路径或 owner PATH 中的命令名，忽略相对 PATH 条目并解析 realpath；
  模板/Benchmark 将具体解释器路径、工具版本和参数写入冻结清单。编译器保留实际
  调用入口名（例如 clang++），验证其真实目标为可执行普通文件，并在新 Benchmark
  清单中另记 compilerRealPath；不能把 clang++ 软链接解析为 clang 后直接调用，
  因为两者的默认链接模式不同。Debug 的信任仍由
  精确 Node/Verifier 摘要与宿主策略授予，PATH 查找不等于授权。候选工具必须同时位于
  隔离后端允许的读/执行范围；禁止为了自定义安装位置任意暴露宿主目录。
- `ADF_NODE`、`ADF_CODEX_EXECUTABLE`、`ADF_AGY_EXECUTABLE` 用于显式选择相应宿主工具；
  真实模型 Benchmark 仍需单独显式运行和专用凭据。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm typecheck
pnpm isolation
pnpm test:portable
```

Codex Cloud 日常开发可使用 [可复用 Portable 环境配置](cloud-environment.md)
中的 `bash scripts/cloud-portable.sh prepare` 和 `bash scripts/cloud-portable.sh verify`，
无需重复手工设置本机工具链路径。

## 测试门禁

| 命令 | 意义 |
|---|---|
| `pnpm isolation` | 打印真实 capability probe 与错误诊断，以及 unisolated 同意所需的 `riskTextVersion` / `hostFingerprint`；仅诊断，不证明安全契约 |
| `pnpm test:portable` | 纯业务 + 不依赖真实 OS 隔离的离线集成；带 `[os-agent]`、`[os-candidate]` 的用例明确排除 |
| `pnpm test:candidate` | 要求真实 Candidate 隔离；排除依赖 Agent 的系统集成；执行真实评估和 Linux/macOS Candidate 安全断言 |
| `pnpm test` / `pnpm test:system` | 强制 Agent 和 Candidate 真实能力预检通过，再执行全部原始用例；不能把 unsupported 算作 pass |

目标 A 的离线集成不使用真实 Agent 服务，也不启动 Agent / Candidate / verifier 的
外部脚本。测试目录中的 offline-host.ts 注册确定性 fixture，以明确的
fixture-agent-no-os 标识冻结**合成工具链证据**，绝不将其报告为 Seatbelt 或 Landlock。
夹具只接受预先登记的 executable 内容摘要、verifier 摘要和合成凭据；在测试模块图中
隔离实际命令路径，真实 Agent 命令包装始终拒绝。生产 Runtime、CLI 和 RPC 没有新增
任何绕过隔离的选项。

原插件仍完成配置校验、编译信封、输入 materialize、结果验证、归因与报告构造；
Kernel 状态机、真实 Runtime 持久化和 CAS、真实 NDJSON/RPC、HTTP Studio 应用、
CLI 参数解析及输出保持实际运行。对照实验的工具链/权限证据明确只是测试数据。
完整 system profile 中迁移的原业务场景仍执行原始真实 Driver 和外部假 CLI；
单独标注的业务夹具回归始终使用数据夹具。Candidate profile 运行真实候选系统用例，
不依赖 Agent 能力的业务测试继续使用适当的夹具，不把模拟测量算作真实 OS 安全验证。

原 69 项逐项分类见 [Portable 测试审计](portable-test-audit.md)，仅 12 项真正依赖真实
OS 隔离或编译执行的系统用例仍按能力门禁排除。

Linux 真实 Agent + Candidate 双层方案、宿主前置条件、验证步骤与 12 项系统门禁详见
[目标 B：Linux 真实隔离验收](linux-isolation-acceptance.md)。开发和真实系统验证分别
使用 portable/system profile。CI 两平台尝试实际完整 system，预检不足显式失败；
授权、具备能力的自建 runner 可通过手动 readiness workflow 验收。仓库维护者在通过
真实系统验收后配置合并门禁。

## 真实系统验收记录与持续门禁

- Linux：官方维护 Ubuntu 22.04、kernel 6.8.0-1073-azure、固定 Bubblewrap 0.13.1；
  [CI 原始证据](https://github.com/t-shao/adf/actions/runs/48281171283/job/148223824422)。
- macOS：[完整 System 及 native C1–C4](https://github.com/t-shao/adf/actions/runs/48279297661/job/148217240300)
  已通过。两平台均完成全量 474 项测试以及原 12 项真实安全用例，无跳过。
- Ubuntu 24.04 hosted Runner 不满足真实隔离预检，继续用于 Portable；受限云仍不能
  提供真实隔离证据。任一实际部署环境必须通过相同隔离前置条件，不放宽安全策略。

## 2026-12-09 Linux 云环境验证记录（基于 de9f552 工作树改造）

| 检查 | 实测结果 |
|---|---|
| `pnpm check`、`pnpm build`、`pnpm typecheck` | 通过 |
| `pnpm test:portable` | 383 passed / 69 skipped / 0 failed（首轮）<br>445 passed / 12 skipped / 0 failed（目标 A 解耦后）<br>447 passed / 12 skipped / 0 failed（目标 B 后端实现后）<br>460 passed / 12 skipped / 0 failed（trusted-only 宿主策略后）<br>462 passed / 12 skipped / 0 failed（编译器调用入口修复后） |
| `pnpm test` / `pnpm test:candidate` | 隔离预检失败，未运行系统用例 |
| Python / C++ / Rust C1–C3 | 三语言均通过 |
| C4 | 真实 Candidate 隔离不可用；portable 明确排除 |
| C++ 原生文件与关闭 stdio、断开管道回归 | 通过 |
| Stage 2A 真实 LLVM IR 离线 Benchmark | 通过；16 项数值等价校验通过 |
| `unisolated` 部署（Agent + Candidate） | 通过：`deployment: unisolated`、`agentIsolation: none`、`candidateIsolation: none`、`isolationLimits: no-os-isolation`；`candidate-passthrough` 真实编译/运行候选，信号终止返回 64、设置失败 125；`deployment.json` 与 `isolation_mismatch` 拒绝跨等级复用与比较；`pnpm isolation --require all` 仍拒绝 |
| macOS System / Linux System CI | 远端合格 Runner 全量通过；未在本云实例运行 |

验证使用 Node 24.22.3、pnpm 11.25.0、Clang 19.1.7、系统 Python 3 和 Rust 1.100.1，
原生客户端 Cargo 测试使用 `--offline`。测试不使用真实模型服务或 API Key。
