# Linux 真实隔离方案与宿主验收

## 1. 状态和选型

Workflow Host 默认使用 `standard`。Agent 使用 Bubblewrap，Candidate 使用 Bubblewrap 与 Landlock。

**历史验收记录。** 项目于 2026-12-09 在官方维护的 Ubuntu 22.04 GitHub-hosted
Runner（6.8.0-1073-azure、Bubblewrap 0.13.1、匹配 ABI 的 Linux 6.8 UAPI）完成真实
验收：Agent 与 Candidate 预检均通过，完整 System 474/474、原 12 项 OS 用例无跳过，
三语言 C1–C4 通过。真实验收仅覆盖实测宿主，不免除其他宿主的逐次能力预检。
受限云环境此前返回 Landlock ENOSYS、Bubblewrap UID mapping 不可用。不能把代码编译、
portable regression 或命令参数检查当作真实 OS 安全证明。

| 方案 | 结论 |
|---|---|
| Landlock ABI ≥ 3 单独作为 Agent | 不采用。目录允许规则不能可靠排除可写工作区中的动态监督器文件，ABI 3 也不限制网络/进程视图 |
| Bubblewrap 私有 namespace（Agent） | 实现。rootless user/mount/PID/IPC/UTS；最小读视图，实际工作的子目录是唯一宿主可写挂载 |
| Bubblewrap + Landlock（Candidate） | 实现。namespace 隔离视图、PID、网络；内层保留并强制施加 Landlock 读写限制，不允许任何单层降级 |
| Seatbelt（macOS） | 保留；复跑原真实安全测试 |
| 无沙箱、chmod-only、跳过内核能力、提权修改宿主安全策略 | 明确禁止 |

### Agent：控制面与工作区

持久 executions.workspace_path 仍是逻辑 attempt 根：

    <dataDir>/workspaces/<run hash>/<seq>/
        .adf-supervisor.lock              # 宿主专有
        .adf-supervisor-proof.json        # 宿主专有
        .adf-supervisor-result.json       # 宿主专有
        .adf-agy-result.json              # 捕获 stdout，宿主专有
        .adf-stdout, .adf-stderr           # 宿主专有
        .adf-agent-work/                  # 唯一宿主可写挂载
            .adf-home/
            .adf-codex-home/ 或 .adf-agy-home/
            .adf-agy-settings.json         # 存在时 readonly bind
            .adf-agy-schema.json           # 存在时 readonly bind
            业务输入、候选产物

Linux 只绑定 work；其父目录在 namespace 内是合成目录，不是宿主父目录。
AGY 受信结果收集走 host managedWorkspaceDir；归因、CAS、停止证明、旧布局恢复仍由
Runtime 处理。额外只读根禁止与工作区、ADF dataDir、明确凭据源及特殊系统目录重叠，
过宽的 /home、/tmp、/var、/etc 等根拒绝；不绑定宿主 /、/home、/tmp、/run、/sys
或宿主 /proc。固定系统工具链目录和最小 loader/DNS/CA 配置只读；/proc、/dev 为
私有 namespace 视图。允许 Agent 既有模型网络权限；版本探针禁网。
禁止新的 user namespace、丢弃 capabilities、私有 PID namespace、parent-death 保证及
监督器继承 sentinel 配合停止/恢复机制；无法建立这些条件即拒绝。

Agent 的共享网络不是独立网络安全边界：其既有模型访问权限可能访问本机网络服务。
执行账户/VM 不得存在暴露的特权或凭据服务、抽象 Unix socket 或可被授权读根访问
的敏感 IPC；按部署需求在宿主侧实施出站策略。严禁把开发者日常凭据目录、容器
管理 socket 或其它项目数据作为授权读根。这里不承诺限制模型服务的目的域名。

### Candidate：两层防护和失败区分

Runtime 固定运行 dist/candidate-runner；Linux 必须先检测 Landlock ABI ≥ 3，随后
由固定系统 Bubblewrap 建立最小 mount view、私有 PID/user/IPC/UTS/network namespace，
再由单独构建的可信 candidate-landlock 入口施加 Landlock。该内层始终为严格读写
限制；Runtime 不提供选择内层或其它后端的配置，受信 verifier 必须使用注入的外层 runner。无 host 网络（包括生产模式），
只有 build 可以修改宿主文件；受信 verifier/testSet/handoff 在宿主外层、不挂载。
系统工具依赖须由管理员安装于受信 /usr、/bin、/lib 等目录。自定义安装若在这些
根之外不自动扩大读/执行权限；须由宿主以受信系统安装位置提供。

Linux 宿主生产候选读权限比历史 write-only Landlock 更严格；要求所有候选输入在
build 内物化。内层受信退出协议和 Bubblewrap 私有 status FD 使 setup 失败返回
125，不伪装为编译错误；正常非零候选失败返回 1。候选运行时环境仍移除凭据和
配置，只保留固定 PATH／专属 HOME、TMPDIR、XDG_CONFIG_HOME／locale。

## 2. Linux 真实宿主要求

- 推荐普通 Linux VM，x86_64 或 arm64，kernel ≥ 6.2，且运行时 Landlock ABI ≥ 3、
  kernel 已启用 Landlock LSM；**版本号不等于能力**。
- 缺少所需隔离能力时，标准部署拒绝相应执行，禁止自动回退。独立 CLI 的 [unisolated 部署](unisolated-deployment.md)
  需要另行明确授权，不能替代系统验收，也不得与隔离基线比较。
- 具备真正 rootless user namespace、mount、PID、IPC、UTS、network namespace；
  系统提供 root-owned、非 setuid/setgid、非组/其他可写的 /usr/bin/bwrap；
  推荐 Bubblewrap ≥ 0.8，并且支持 disable-userns、die-with-parent、sync-fd、
  json-status-fd、remount-ro。必须由非 root 的专用执行账户运行。
- 管理员预先配置合规的宿主安全策略、内核和依赖；严禁为了通过测试关闭
  AppArmor/SELinux/seccomp、使用 privileged 容器、放宽已有云沙箱或授予提权。
  不符合能力要求时更换已获授权的合适 runner。
- 工作目录、system toolchain 和 approved readonly roots 不得含敏感 bind mount /
  IPC socket / 专用凭据的别名；不可使用同时承载其他信任域的多租户共享账户或
  有凭据的日常开发环境。ADF 数据目录必须为账户独占，工作区不得置于系统读根下。
- 安装 Node/pnpm、clang/C++17、Python 3、Linux Landlock 开发头文件和 Git。
  CI 使用固定 Node 24.22.3 和 packageManager
  指定的 pnpm；能力测试的 clang 与 Python 使用安装在正常系统工具路径的版本。

## 3. 验证顺序（无模型服务/真实 API Key）

在已授权、符合上述条件的 Runner，使用非 root 执行账户：

    pnpm install --frozen-lockfile
    pnpm check
    pnpm build
    pnpm typecheck
    pnpm isolation --require all
    pnpm test:isolation
    pnpm test:system
    # Legacy C1–C4: run from the pinned checkout described in legacy-archive.md.

预检必须报告 Linux agent=bubblewrap、candidate=bubblewrap-landlock 且 available=true。
任一不可用时停止系统验收，不继续宣称“安全已验证”。单独 Candidate 验收允许先执行
pnpm test:candidate（仍要求两层 Candidate 后端）。普通云仅运行 pnpm test:portable。
macOS 运行完整 system，两个后端应为 seatbelt。历史 C1–C4 在归档中独立验证。

CI 在 Linux 和 macOS hosted runner 尝试真实完整系统门禁，能力不足即红；
手动 readiness workflow 可在预先注册、维护者授权的 Linux self-hosted/adf-isolation
runner 上进行完整验收。该 runner 必须为专用、无真实凭据的受信测试环境，并提前
安装上述依赖。不在普通 PR 上盲目使用具有特权的自建 runner。

## 4. 主线与归档验收

主线检查原生 Owner 的精确授权、审批、凭据隔离、进程停写、崩溃恢复和回执复用。原生 Codex 测试使用离线程序，仍须经过真实 OS 边界。独立编译与重启复核在仓库根目录运行：

```sh
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false node benchmarks/workflow-ticket-import/langgraph/test-stock-compiler-opt.mjs --isolated
```

完整矩阵见[原生验证工作流](../../.github/workflows/adf-linux-attributed-eval.yml)。记录宿主、版本、预检及失败用例。不得把缺失能力、跳过或合成夹具计为通过。

旧 12 项及扩展后的 14 项系统检查、三语言结果和试验过程见[固定归档](legacy-archive.md)。2026-12-09 的 [Linux](https://github.com/t-shao/adf/actions/runs/48281171283/job/148223824422) 和 [macOS](https://github.com/t-shao/adf/actions/runs/48279297661/job/148217240300) 记录仅覆盖当时的版本与宿主。上文 AGY 目录描述适配器布局。新增的[工作流准入](../design/agent-trajectories.md)仍需在 Linux 上独立验收真实 AGY 执行。
