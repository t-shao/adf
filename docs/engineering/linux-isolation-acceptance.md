# 目标 B：Linux 真实隔离方案与宿主验收

## 1. 状态和选型

已实现两个生产 Linux 后端，并于 2026-12-09 在官方维护的 Ubuntu 22.04 GitHub-hosted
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
- 宿主不满足上述条件时，owner 可签署 `consent.json` 选择
  [Unisolated 部署](unisolated-deployment.md)。该部署没有任何 OS 隔离边界，只由同意文件
  约束能力范围；其运行结论不构成这里的验收等级，也不能代替 14 项系统用例。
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
macOS 重复完整 system 与 C1–C4；mac 应为 seatbelt 后端。

CI 在 Linux 和 macOS hosted runner 尝试真实完整系统门禁，能力不足即红；
手动 readiness workflow 可在预先注册、维护者授权的 Linux self-hosted/adf-isolation
runner 上进行完整验收。该 runner 必须为专用、无真实凭据的受信测试环境，并提前
安装上述依赖。不在普通 PR 上盲目使用具有特权的自建 runner。

## 4. 真实隔离系统测试逐项验收

| # | 测试 | 真实通过条件 |
|---:|---|---|
| 1 | Runtime Stage2B — 真实四轮 clang++ | 成功实际编译三轮；第 4 轮普通编译失败分类正确；C3 最佳并能 CAS 重开 |
| 2 | Runtime Stage2B — 候选写边界 | Build 写成功，外部合成 handoff 不可改写且内容不变 |
| 3 | Runtime Stage2B — 严格候选读写 | 私有输入读失败，结果写失败；受控宿主 loopback 正向对照可连接、隔离候选无法连接 |
| 4 | Runtime Stage2B — verifier / candidate 凭据 | 仅合成 debug 凭据；实际 verifier/candidate 环境无泄漏，正确基线归因仍可测量 |
| 5 | Runtime Stage2B — 编译器不可用 | 缺工具/隔离 setup 与普通编译失败区别明确，无伪造 EvalReport |
| 6 | Runtime Stage2C — Debug Codex | 仅显式 auth 可用；host 读写拒绝；真实 supervisor lock/proof 不可访问，凭据清理；取消后无继续写入，持久停止证明有效 |
| 7 | Runtime Stage3A2 — Debug AGY | 仅专用凭据，owner-approved root 只读；host 私有读写拒绝；AGY settings 只读、raw result/lock 拒绝篡改，捕获完整结果及凭据清理 |
| 8 | CLI Web Inspector — 启动策略快照和 owner | 实际独立 owner、真实进程凭据注入、策略快照一致及脱敏，准确报告附着外部 owner 时的同步状态 |
| 9 | CLI Benchmark A — 实编译四轮 | 四轮真实候选执行、持久化、独立恢复 C3、真实数值等价验证 |
| 10 | CLI Benchmark A — mock Codex + 真实 timing | 真实隔离下运行假 CLI，实际编译与计时，明确 mock，无模型调用 |
| 11 | CLI Stage3A1 — serve-stdio | real owner 策略拒绝/接受正确；实际 verifier 凭据隔离、对照比较正确 |
| 12 | CLI Stage3A1 — Web | HTTP 真实 owner 策略不可越权；实际 verifier 凭据隔离、对照比较正确 |
| 13 | Runtime Stage2C — Codex stdin | 绑定输入通过受监督进程的 stdin 完整传递，无工作区文件或命令行参数副本 |
| 14 | CLI GEPA — Codex 登录 | 隔离进程只收到选定的登录材料，宿主原始登录文件不可读，其他凭据和设置未注入 |

硬门禁要求全部 `[os-agent]` 和 `[os-candidate]` 用例在真实 Linux 通过且无跳过，
Linux 和 macOS 的完整 system 套件及 Python C1–C4 均须通过。任何失败须保留实际错误和失败测试名，不能改
profile、删除断言、扩大挂载权限或用 synthetic host 代替真实后端。保留原始测试报告、
capability 诊断、kernel/工具版本及 CI run 证据，才可把目标 B 标记完成。


## 5. 本轮受限云验证记录

- Python/C++/Rust 客户端已有 Goal A 的 C1–C3 通过记录；C4 仍要求真实 Candidate。
- 本轮格式检查、构建（含 candidate-runner 和 candidate-landlock）、类型检查通过。
- Portable Suite: 447 passed、12 skipped（仅真实系统用例）、0 failed。
- 实际 Agent probe: Linux isolation requires a non-root owner and root-owned
  non-setuid /usr/bin/bwrap（当前云的 bwrap 所有权映射不符合宿主前置条件）。
- 实际 Candidate probe: Landlock ABI probe failed: Function not implemented。
- test:isolation / 完整系统门禁必须在预检失败处退出非零，12 项没有在当前实例执行。
- 上述为受限云实例的历史记录；该实例仍不具备真实隔离能力。后续合格 CI 验收见下文。

### GitHub-hosted Linux Runner 验收记录（2026-12-09）

在 [System / ubuntu-24.04](https://github.com/t-shao/adf/actions/runs/48272434759/job/148193446777)
的真实预检中，Bubblewrap 已安装，但在私有 network namespace 初始化阶段返回
`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`。
Agent 与 Candidate 均因此拒绝，测试命令非零退出；12 项系统测试和完整 native C4 未执行。
这与受限 Codex Cloud 实例的 Bubblewrap UID 映射 / Landlock ENOSYS 原因不同，
不能由 Portable 成绩替代。该 Runner 尚不能承担真实 OS 隔离验收，
须使用通过相同预检的专用 Linux Runner；不得关闭 namespace 或降低调用权限限制来通过测试。

### 官方维护 Runner 兼容性验证

Linux System CI 使用官方维护的 Ubuntu 22.04 镜像（官方镜像清单报告 6.8
内核），Ubuntu 24.04 继续运行 Portable。镜像版本不是验收证据：所有真实能力预检、
系统用例、native C1–C4 及既有安全断言保持原样。不得为了成功修改宿主安全策略；
若该镜像仍不满足能力要求，则必须使用符合原文档条件的专用 Runner。

第一次 Ubuntu 22.04 验收（[CI](https://github.com/t-shao/adf/actions/runs/48280593434/job/148221798594)）：
实际 kernel 为 6.8.0-1073-azure，但发行版 Bubblewrap 0.6.1 不支持 disable-userns，
linux-libc-dev 5.15 缺少 ABI 3 的 UAPI 声明，因此原预检正确拒绝。
该专用 CI runner 使用固定上游 Bubblewrap 0.13.1 发行包（SHA-256 校验、保留
SELinux 支持、非 setuid root-owned 安装）和官方 Linux 6.8 的 Landlock UAPI
头文件（固定 commit 与 SHA-256、仅编译期 include 路径）。不修改宿主 LSM、
namespace、seccomp 或权限策略，也不修改 Runtime 原有能力判断。
具体入口为 `scripts/ci-linux-isolation-toolchain.sh`；每次运行必须实测原完整门禁。

### 真实安全门禁通过（2026-12-09）

实际 [Linux System PR CI](https://github.com/t-shao/adf/actions/runs/48281171283/job/148223824422)
与 [push CI](https://github.com/t-shao/adf/actions/runs/48281156090/job/148223772098) 在
提交 `b4c0322` 上均通过：

- 实际 kernel 6.8.0-1073-azure x86_64，Bubblewrap 0.13.1，使用校验的 Linux 6.8 UAPI。
- 原始预检：Agent available=true / bubblewrap；Candidate available=true / bubblewrap-landlock。
- Kernel 134、Protocol 7、SDK 3、Runtime 187、CLI 143，共 474 passed / 0 skipped / 0 failed，
  包含原 12 项真实 OS 用例、严格 C++ 编译及原读写/网络/凭据断言。
- Python、C++、Rust 完整 C1–C4 均通过，无真实模型调用或 API Key。
- [macOS System CI](https://github.com/t-shao/adf/actions/runs/48279297661/job/148217240300)
  在 Xcode 工具链修复后同样 474/474 及完整 C1–C4 通过。
- Ubuntu 24.04 hosted Runner 和受限 Codex Cloud 仍不具备已验证的真实隔离能力；
  Portable 仅用于开发验证，不将镜像替换或构建结果当作安全证明。

此记录满足目标 B 约定的真实 Linux 与 macOS 系统验收条件，不改变任意新宿主
的 fail-closed 前置条件。保留完整原始 CI 记录，并持续运行同一安全门禁。
