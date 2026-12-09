# ADF Codex Cloud 开发环境（Portable）

## 定位

此配置用于日常 Linux 云开发、构建和不依赖真实 Agent/Candidate OS 隔离的离线验证。
不更改标准部署，不开启特权容器，不更改宿主内核、网络策略或隔离门禁。
正式运行平台的真实系统测试须在
[符合隔离前置条件的专用 runner](linux-isolation-acceptance.md) 验收。

## 可复用配置的工具链

在 Codex Cloud 的环境 setup 阶段预置下列工具及匹配的原生头文件：

| 项目 | 已验证配置 / 要求 |
|---|---|
| Node.js | 24.22.3（最低 22）；原生 headers 必须和实际 Node 版本完全一致 |
| pnpm | 仓库 `packageManager`；当前云 11.25.0 已验证 |
| C++ | 系统 C++17 编译器、Make、Git、OpenSSL 开发头与 libcrypto |
| Clang | 已验证 19.1.7，供 Benchmark / 测试使用 |
| Python | 系统 Python 3，当前已验证 3.13.5 |
| Rust | 1.100.1，支持 lockfile v4；Cargo conformance 使用 offline |

安装系统包遵循 Cloud 环境所支持的包管理机制。需要的 Linux 包通常包括
`g++`、`make`、`git`、`clang`、`python3`、`libssl-dev`。Rust 和 Node
头文件使用官方工具链，不修改 sudo、seccomp 或 Linux namespace 配置。
保留现有 package-manager 网络白名单，不注入真实模型服务凭据。

## Setup / Verification 命令

在 checkout 的 ADF 仓库根目录执行：

```sh
# Environment setup：工具链前置检查 + 安装锁定依赖
bash scripts/cloud-portable.sh prepare

# 日常开发验证（包括三语言 C1–C3）
bash scripts/cloud-portable.sh verify
```

需要仅做预检时，执行 `bash scripts/cloud-portable.sh check`。

脚本从显式环境变量、PATH 或当前 workspace 的已准备工具链目录定位工具，
检查 Node 原生头文件与当前 Node 版本完全匹配，再执行原有仓库命令。
不读取 `.env.local`，也不在全局 shell 配置中注入变量。若系统工具未预置，
prepare 会明确报错，不能把缺失工具或系统隔离能力算作测试通过。

在当前 Codex Cloud checkout，workspace 根目录可直接推导。若安装目录不同，可设置：

- `ADF_CLOUD_WORKSPACE`：workspace 工具链缓存根目录（默认仓库父目录）。
- `ADF_NODE_INCLUDE_DIR`：匹配 Node 的 `include/node`。
- `ADF_TEST_CXX`：Clang++ 可执行路径。
- `ADF_PYTHON`：Python 3 可执行路径。
- `ADF_CLOUD_RUST_ROOT` 或既有 `CARGO_HOME`、`RUSTUP_HOME` 和 `PATH`：Rust 工具链位置。

这些配置只作用于调用脚本的进程及其子进程。当前实例已有的 workspace 缓存可直接复用；
新实例须由保存的环境快照预置工具链，或在 setup 时完成安装。
脚本本身不会改变云环境的发布版本，也不会绕过缺失前置条件。

## 发布为可复用的 Cloud 环境

在 **Settings → Codex Cloud → Environments** 的 ADF 环境配置中，
保留现有安全/网络设置，在 setup 阶段使用上面的 prepare 命令；
确保准备后的环境快照包含工具链及匹配 Node headers。
将 verify 作为日常验证入口。保存并发布新的环境版本后，
新建一个测试任务执行 check 和 verify，核实可复用配置确实生效。

PR 未合并时，可使用其 feature 分支进行验证；合并后使用 main。
本任务中已成功验证的当前实例不代表已发布新环境版本。

## 真实系统测试仍为独立门禁

`pnpm test:portable` 的真实隔离探测仅作诊断，明确排除 12 项系统用例。
native C4 也依赖真实 Candidate 隔离，不属于本 profile。
在具备真实隔离能力的宿主执行 `pnpm test:system` 与三语言完整 conformance；
不将 Portable 结果或本云环境的不可用探测视为真实隔离通过。
