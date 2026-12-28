# Linux / macOS 开发与运行兼容性

## 当前支持层级

| 能力 | macOS | Linux（具备 Bubblewrap + Landlock ABI ≥ 3） | 受限 Linux 云环境 |
|---|---|---|---|
| 格式、类型检查、构建、纯 Kernel / Protocol / SDK | 支持 | 支持 | 支持 |
| Portable 离线业务测试 | 支持 | 支持 | 支持 |
| Shell Evaluator 真实候选隔离 | Seatbelt | Bubblewrap + Landlock（Ubuntu 22.04 CI 已验收） | 系统调用不支持时拒绝 |
| Workflow Host 的 Codex 隔离 | Seatbelt（CI 已验收） | Bubblewrap（Ubuntu 22.04 CI 已验收） | 拒绝 |
| [AGY 专用登录复用](../design/agent-trajectories.md#复用本机专用登录) | Google 签名和 Seatbelt，已验证两次真实任务 | 指定 Linux x64 / ARM64 构建、Bubblewrap 和 seccomp，已用合成数据验证 | 缺任一能力均拒绝 |
| Python stdio | 支持 | 支持 | 仅验证可移植流程 |

工作流默认使用 `standard`。独立 CLI 支持显式 [unisolated 开发部署](unisolated-deployment.md)，不得用于隔离验收。[trusted-only](trusted-only-deployment.md) 仅在归档中可用。`codex@1` 和 `agy@1` 均需独立授权，AGY 的 Linux 真机登录及工具调用尚待验收。每台宿主均需独立预检。

## macOS 严格 Candidate 的 Xcode 工具链

GitHub-hosted macOS 镜像的 Xcode.app 默认路径可能是版本化安装目录的软链接。
严格 Seatbelt 已经允许固定系统 Xcode / 官方 Command Line Tools 目录，禁止通过
软链接自动扩大读取范围。Candidate 仅选用真实路径与既有许可路径完全一致的工具链；
若固定 Xcode 路径为版本化别名，则使用已安装的官方 Command Line Tools。
如果没有可用的受支持工具链，仍保持原有隔离边界并拒绝无法执行的操作。

macOS System CI 在运行测试前选用镜像内预装的 CLT。原生编译与隔离复核步骤见[主线与归档验收](linux-isolation-acceptance.md#4-主线与归档验收)。

## 开发工具链

- Node.js ≥ 22（CI 固定 24.22.3）、pnpm 使用 `package.json` 的 `packageManager` 版本；
  匹配的 Node 头文件、C++17 编译器（Linux 还需要 Landlock 开发头文件）、Clang（编译器 Benchmark）、Python 3、Git。
- `CXX`：Runtime 原生构建的编译器；未设置时使用系统 C++ 工具。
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
| `pnpm isolation` | 打印真实 capability probe 与错误诊断，以及历史部署使用的 `riskTextVersion` / `hostFingerprint`；仅诊断，不证明安全契约 |
| `pnpm test:portable` | 纯业务 + 不依赖真实 OS 隔离的离线集成；带 `[os-agent]`、`[os-candidate]` 的用例明确排除 |
| `pnpm test:candidate` | 要求真实 Candidate 隔离；排除依赖 Agent 的系统集成；独立编译验证见[主线验收](linux-isolation-acceptance.md#4-主线与归档验收) |
| `pnpm test` / `pnpm test:system` | 强制 Agent 和 Candidate 真实能力预检通过，再执行主线测试；不能把 unsupported 算作 pass |

当前门禁见[隔离验收](linux-isolation-acceptance.md)。历史兼容矩阵与测试迁移记录见[归档索引](legacy-archive.md)。
