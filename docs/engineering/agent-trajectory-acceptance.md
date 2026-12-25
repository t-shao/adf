# 双 Agent 和 ATIF 2.0 验收记录

2026-12-24 在 macOS 上运行真实 Agent，12 月 25 日用审查后的构建复核。基线为 `50d7984f5dd958fb8828023de560a2db2beae394`。任务只使用独立合成的 C++17 单函数和测试数据。原件、私有策略、登录和组织数据均不随仓库发布。[运行方法和权限](../design/agent-trajectories.md)

## 正式 CLI 验收

使用 `node packages/cli/dist/bin.js` 的 `run → status → decide`，核对角色、程序、权限、完整提示词和采集范围后批准，随后 `resume` 或 `cancel`。所有命令使用同一任务的私有目录、策略和 `--runner-executable`。Agent 和 Candidate 均通过 Seatbelt 隔离。每轮 `compiler-opt` 以受管的 Apple Clang 编译和运行候选，比对 0 至 255 的 256 行结果。预算为一轮，成功时 `budget_exhausted` 返回 256 分胜者。

| 合成任务 | 观察与验收 |
|---|---|
| Codex 0.174.0 只读内联 | 合成 Memory 项目第一次 `memory.recall` 成功，第二次触发一次调用上限。两次参数、返回与错误可分别核对。候选通过 256/256，恢复结果一致 |
| Codex 文件交付 | 两次命令在嵌套隔离下失败，没有退出码。CLI 回合完成，ADF 因缺少候选拒绝交付，保留两种状态 |
| AGY 1.5.31 文件交付 | 成功读取基线、尝试读取缺失文件、写入候选。使用 `--sandbox`。逐次登录与专用登录均通过 256/256 |
| 取消和超时 | 两种 Agent 均从 CLI 取消，重复取消保持 `cancelled`，已停写的部分原件可读，未评测。Codex 输出前取消为 `empty`。AGY 登录时取消为 `unavailable`。早期 AGY 认证失败后超时进入对账，取消后原件不变 |

## 专用登录跨任务复验

2026-12-24 16:28 UTC，在 [Mac 专用登录入口](../design/agent-trajectories.md#复用本机专用登录)使用现有 Google 账号完成一次注册，无需 API Key。日常终端登录在空白 HOME 中不可用。ADF 没有导入日常配置，只有签名核验通过的 AGY 在 Seatbelt 内只读引用专用目录的两个登录文件。

两次正式运行共用一个本机授权。独立配置、策略、运行目录、审批、临时 HOME、原生会话和评测。每次只执行一次 `login --status` 和一次生成，登录日志为 0 字节，均未再打开浏览器。模型 `gemini-4-neon-high` 来自原生记录。

| 证据 | `cpu-agy-profile-one` | `cpu-agy-profile-two` |
|---|---|---|
| 合成函数 | 重复加法化简成 `1u + 11u * x` | 13 次翻转最低位化简成 `x ^ 1u` |
| Candidate 隔离评测 | 256/256 | 256/256 |
| 生成尝试 | `attempt-49f6fef5e7ccc19554128b79890847c52791b81487baf70189bf968191e12b87` | `attempt-d420cb4ac0c2284e0266562d4626bbcb72f600e88f7f67182e2c6579723d22e6` |
| 信封 SHA-256 | `3b62ea4400ff6bbde2bae68afa303dc85b00985cc2fe08482ac16e79842f101a` | `e241aa91ecd8fe1b9e1de87924192ce9191fd607d1a99601fe174ede850d9a21` |
| 原件字节及 SHA-256 | 4,755 · `589f7c9642f1fb96d381067db168ecd9e6b25020d30953d2aea22d27a9686b18` | 4,335 · `f3563eca12ec04024470aa313e34395079032a07f9c6658701456e08573f20d0` |
| ATIF 字节及 SHA-256 | 8,150 · `c82e6c656c6f759511c84f2f654c47a7d5358b3d690ebdf361d55ecfd60c5fc6` | 7,697 · `1dde448404a349ddfe8f7b8621e7d765e1c8288b2e7ff2230674db9e47195f8f` |
| 评测尝试 | `attempt-3514328528fed1d7baa442638ff90430d0c3285974893725cdcd894ef8df224f` | `attempt-336bfb55115db12a26f9e39000b2e49dfe641eb550d0e4295686e1756c74f012` |
| 开发报告 SHA-256 | `e02fe0cd5ade012de8557b33e029a1a08c7ba42a33316d0a8033fc5db3151431` | `2c27dd2a6d8b10b0ec432deefdad73f5a645baffa07748801971d3c5f166abc6` |
| 宿主观测生成命令用时 | 29.66 秒 | 25.43 秒 |
| ATIF 输入（含缓存）/ 缓存读取 / 输出 token | 45,612 / 26,959 / 1,794 | 45,157 / 26,765 / 1,463 |

- 两次均产生 5 步、3 动作和 1 次预期的文件读取错误。逐项核对参数、返回、错误与起止时间，写入参数和 69、61 字节的候选分别完全相同。临时 HOME、交付文件副本和封存中间文件已清理，原件和 ATIF 不含专用授权 ID 或登录路径。
- 每次运行两次 `resume`，仍各有一次生成、一次评测。12 月 25 日重建 CLI 后，`status` 再次确认两个 256 分胜者与两种 Agent 的取消结果。07:59 UTC，距注册约 15 小时 31 分钟，专用登录在全新沙箱的官方状态检查退出 0，未追加模型调用。未核查令牌刷新，不能保证 Google 会话永久有效。
- 不存在的授权 ID 在正式 CLI 审批后仍被拒绝，未产生生成尝试。另用[公开夹具](../../packages/runtime/tests/agy-profile.test.ts)验证停用、篡改、越权读写和启动子进程均被拒绝。测试不改动实际登录。

## Linux 专用登录验证

2026-12-25，在不挂载宿主目录的 Debian 13 ARM64 虚拟机内，用普通用户运行 Node 24.22.3、Linux 6.12 和 Bubblewrap 0.12.0。Agent 和 Candidate 预检分别为 `bubblewrap` 和 `bubblewrap-landlock`。

- 按 [Google 安装脚本](https://antigravity.google/cli/install.sh)引用的 [x64](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json) 和 [ARM64](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json) 发布清单，校验 `1.6.4-4620199824064512` 两个压缩包的 SHA-512，再核验解压后 `antigravity` 的 [SHA-256](../../packages/runtime/src/execution/agy-profile.ts)。清单会更新，运行时只读本机程序并比对固定值。
- 官方 ARM64 程序在断网环境的两个独立工作区中分别完成版本探测，均返回 `1.6.4`，`login --help` 列出 `--no-browser`，空白 HOME 的 `login --status` 返回 1。允许同组用户写入的副本被拒绝。以合成无效文件走 `run → decide`，状态检查失败，未启动生成。执行 `disable` 后新任务被拒绝。
- [无凭据夹具](../../packages/runtime/tests/agy-profile.test.ts)在两个独立 HOME 中访问同一对只读文件。写入、读取同目录设置、访问前一任务、派生进程和替换程序均失败。未迁移 Mac 登录，未在 Linux 登录 Google 或调用模型。Linux 的真实登录文件布局、刷新、工具调用及跨任务生成仍需单独验收。

在这台虚拟机里，原版的文件摘要缓存可能复用同一时钟刻度内改写前的结果。对照原 PR 的恢复用例，10 次有 9 次失败。Linux 上对修改时间过近的程序重新计算摘要后，同一用例连续通过 10 次，150 组等长程序快速改写均未出现旧摘要。包含 Bubblewrap 预检的程序核验首次约 425 毫秒，后续五次在 8 至 26 毫秒之间。此数据仅代表该虚拟机。

在具备[Linux 隔离条件](linux-compatibility.md)的宿主上，安装锁定依赖后可离线重跑夹具。

```sh
pnpm build
pnpm isolation --require all
pnpm --filter @adf/runtime exec vitest run tests/agy-profile.test.ts tests/runner-contract.test.ts tests/trajectory.test.ts
```

真实复验需在目标机按[注册步骤](../design/agent-trajectories.md#复用本机专用登录)单独授权。先运行 `check`，用同一 ID 分别批准两个新目录下的合成任务，再验证各自的回执、工具记录、结果与恢复。不在 CI 注入账号。

## 原件和报告核对

审查后用同一 [Run Archive 读取器](../../packages/runtime/src/host/trajectory.ts)重放 12 次尝试。上面两次与下表八次都通过官方 JSON Schema 和 SDK 校验，重复读取字节一致。另两次在登录阶段取消，均无可用原件。AGY 的 `browser-4`、`browser-stop-2` 和两个专用登录任务使用 `transcript_full.jsonl`，其他 AGY 行属于早期流式归档。时间是宿主观测的生成命令窗口，未分摊到步骤。

| 实际运行 | 原件事件 / 字节 | ATIF 步骤 / 动作 / 动作错误 | ATIF 字节 | 宿主进程耗时 |
|---|---:|---:|---:|---:|
| `cpu-codex-mcp-2` | 9 / 1,849 | 4 / 2 / 1 | 5,560 | 90,863.7 ms |
| `cpu-codex-real-1` | 9 / 1,371 | 4 / 2 / 2 | 4,440 | 61,499.1 ms |
| `cpu-codex-mcp-stop-2` | 5 / 1,053 | 2 / 1 / 0 | 3,952 | 62,952.9 ms |
| `cpu-agy-browser-4` | 8 / 4,369 | 5 / 3 / 1 | 7,715 | 27,809.4 ms |
| `cpu-agy-browser-stop-2` | 7 / 3,794 | 4 / 3 / 1 | 6,953 | 21,570.4 ms |
| `cpu-agy-browser-2` | 28 / 8,489 | 5 / 3 / 1 | 6,368 | 32,935.0 ms |
| `cpu-agy-browser-stop-1` | 12 / 4,921 | 4 / 3 / 1 | 5,622 | 23,949.4 ms |
| `cpu-agy-stream-1`，预检加入前 | 1 / 292 | 1 / 0 / 0 | 2,520 | 30,328.8 ms |

<details>
<summary>原件与 ATIF 的 SHA-256</summary>

| 运行 | 原件 SHA-256 | ATIF SHA-256 |
|---|---|---|
| `cpu-codex-mcp-2` | `4682f1dfb3b9684b33fd3b0b57698a6b1c6247ea182a32db76d3788e6f3406c8` | `4520bb5789dd6b4b7b2240f4902306d06f27cb64deb669b6e77bb26e6308de66` |
| `cpu-codex-real-1` | `227831870a2f3cdbc8e301cea1f33a6186e69ea60222a3bc19320bcc36bfd3e5` | `b897820dd6033454edb00860db0b2bf2957f15d981392baaf86b48d9725a9817` |
| `cpu-codex-mcp-stop-2` | `1503567cde1bbda7a8483698a50cdf595415c634c65be054ca2d4ce9329d2bb0` | `256ef7d914e694d8ca1a881e65a70507fa23a7fbd96911f8e18f0fa74f5dbc5f` |
| `cpu-agy-browser-4` | `5545766391f4727e8643385c91e5f93c0b1f08c214c5c5fe9ea7cee96668b49a` | `e87073d630342aa2eb3d15c0839a374015dbd0b979837bc2717f4d22b51f95c5` |
| `cpu-agy-browser-stop-2` | `a9b5b89d29096b62ec541f7cd55730c5da0ed7696f4926f861d177178c2432b9` | `5dc000b98b7331fc4caa01fd95d63e88a5c8684d2c80c72f0d0920be789abcb5` |
| `cpu-agy-browser-2` | `a731084c4878889c039e11b8b2de6bfc41372e1575ccf847c1286a8e42e69b3e` | `d036b63981618cfbc96e86cb72225bd89ffc833345fedc2fcc131c556b59900b` |
| `cpu-agy-browser-stop-1` | `b9e75e527b3b311e2275fb4111c195e7d23c2e9968caafa794e1584f3104d72e` | `471db6a9c70fcea97d6f40b53177f0e106c1bf0a3ebcfbd1821ed7e8c9333635` |
| `cpu-agy-stream-1` | `4a2b7f3c944be8f8ebf50e2dc83a022c7ae47a91bdd28b9da0d3b735a548c552` | `bc1786c343cb9f1bc9e6d611c74fb5f498d59ca4ce294ad52c4f22c5247e2a2a` |

</details>

- 对 AGY 原生成功和取消各一次，在本次临时 HOME 清理前打开只读描述符，停写后与 CAS 核对会话、字节和摘要。真实工具返回类型为 `MODEL/GENERIC`，官方样例为 `SYSTEM`。原生时间精度到秒。Codex 流未提供的时钟和模型保持缺失。
- GEPA 0.1.4 在本机通过相同的离线回调接收完整 ATIF 和各自已核对的开发报告，反思输入字节摘要一致。Codex 成功样例的生成尝试为 `attempt-cbf803f805639ace18402309ce901be95da610ebb9b3289b7df129d2be18d554`，开发报告摘要为 `0c11a1d16674348bd7e50d8d3645187e7f681d045a88630591db20d0d9dc490f`。没有调用反思模型、改写提示词或提供留出数据。
- 对同一次 Codex 运行采集的本机 OTLP 为 9,838 字节、18 个 span、3 条 trace。工作流根 span 的关联 ID 均匹配。AGY 原生成功样例为 6,680 字节、13 个 span、3 条 trace。官方 OTLP 导入器两次均得到 0 个交互步骤和动作。外部离线消费未生成 `adf.reflection`。Codex 归档打开后，独立启动 Python 读取轨迹和评测 5 次用时 225–288 ms，中位数 260 ms。未测大规模并发或模型费用。

## 复用和边界

[Harbor #4927](https://github.com/harbor-framework/harbor/pull/4927) 使用官方 [AGY 适配器](https://github.com/harbor-framework/atif/tree/8fae085020bd737a3fc712cfbcae032cb8433c49/sdks/python/src/atif/adapters/antigravity_cli)。ADF 用同一次尝试的会话 ID 定位唯一原件，通过 `ConvertOptions(filename=...)` 传入内存字节。没有按修改时间搜索或保留第二份原件。官方 Codex 和 AGY 转换、事件归并、动作标准化、序列化、校验和 Schema 均直接复用。

| 输入 | 观察 |
|---|---|
| 官方 `minimal` 和 `rich_session` | 分别得到 3 步 / 1 动作 / 0 错误和 4 步 / 3 动作 / 1 错误。命令退出码分别为 0 和 1。后者在工具出错后继续并完成，截到出错处则为 `failed` |
| 用后者前两次调用构造的 `stream-json` | 两个动作的名称、参数、输出、错误标志和消息与原生转换相同。流样例没有退出码，保持缺失。官方适配器直接读取该流报 `UnsupportedFormatError` |
| 人工互换两个返回的步骤编号 | 无调用 ID 时按先入先出配对，命令错误被归给 `view_file`。加上调用 ID 后归给 `run_command` |
| 人工取消和截断 | 规划器取消为 `cancelled`，仅工具取消为 `failed`。工具未返回即结束或追加半行，SDK 仍给出 `completed`。ADF 在停止回执下将未结束的流标为 `cancelled` 并记录半行字节数 |
| 人工删除字段 | 删去模型和全部时间后，模型缺失，SDK 填入 1970 年与 0 毫秒。空字符串与未提供的工具结果均省略 `output`。这些结果均能通过格式校验 |

上表为[离线对照](../../packages/runtime/tests/test_atif_trajectory.py)，与真实模型验收分开。ADF 根据原件和受管进程证据校正中断、缺失时间、空白及未返回的差异。无 ID 的并行返回仍依赖上游顺序。子会话仅有合成样例覆盖。

最初的 894 行运行代码净增包含转换和依赖 389、执行和存储 310、归档和读取 130、准入审批 52、插件和工具链 13。另有测试 1,144 和文档 191。加入原生采集和专用登录后，含 Linux 支持的版本相对基线净增执行与宿主代码 1,130 行（含原生进程限制和构建）、可选 Python 读取器及依赖声明 515 行、所有者工具 89 行、测试 1,995 行。消费者无需按 Agent 分支，生产代码总量仍然增加。

按[转换器](../../packages/runtime/python/atif_trajectory.py)函数首尾行统计，Codex 补差 116 行、原生 AGY 补差 84 行。旧 AGY 流式读取 120 行仍服务已归档的原件，官方转换器不能读取这种输入。原有 Codex 受限摘要的 47 行解析只服务明确选择的旧写入模式。保留两者的兼容能力时，可直接退役的专用解析为 0 行。授权、文件校验、封存、恢复和评测归属属于 ADF。

## 离线复现

macOS 完整门禁通过 385 项，跳过 2 项 Linux 专属检查。便携模式通过 332 项，跳过 55 项。Debian ARM64 完整门禁通过 380 项，跳过 7 项需要独立 GEPA 解释器的测试。便携模式通过 327 项，跳过 60 项。Mac 另通过 ADF 一致性测试 23 项和上游 AGY 测试 15 项。

Node 25.8.2、pnpm 11.22.0、Python 3.14.3。先按[项目说明](../../README.md)安装锁定的工作区依赖。下面的命令使用独立的 Python 环境，测试只用合成输入。需要本机真实 Agent 和 Candidate 隔离能力。

```sh
work="$(mktemp -d)"
python3 -m venv "$work/atif-env"
python3 -m venv "$work/gepa-env"
export ADF_ATIF_PYTHON="$work/atif-env/bin/python"
export ADF_GEPA_PYTHON="$work/gepa-env/bin/python"
"$ADF_ATIF_PYTHON" -m pip install -r packages/runtime/python/requirements-atif.txt
"$ADF_GEPA_PYTHON" -m pip install gepa==0.1.4
git clone https://github.com/harbor-framework/atif.git "$work/atif"
git -C "$work/atif" checkout --detach 8fae085020bd737a3fc712cfbcae032cb8433c49
"$ADF_ATIF_PYTHON" -m pip install pytest==9.2.0 jsonschema==4.26.0
mkdir -m 700 "$work/test-home"
adapters="$work/atif/sdks/python/tests/adapters"
env -i HOME="$work/test-home" TMPDIR="$work/test-home" PATH=/usr/bin:/bin PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 \
  "$ADF_ATIF_PYTHON" -I -B -m pytest -p no:cacheprovider -q -k antigravity \
  "$adapters/test_antigravity_cli_adapter.py" "$adapters/test_goldens.py"
"$ADF_ATIF_PYTHON" -I -B packages/runtime/tests/test_atif_trajectory.py "$work/atif"
pnpm check && pnpm typecheck && pnpm build
pnpm isolation && pnpm test
pnpm test:portable
```

- [运行时测试](../../packages/runtime/tests/trajectory.test.ts)使用 CLI 夹具和真实 OS 隔离，覆盖凭据选择、明确授权、未采集、空白、超限、进程失败、超时、取消、等长篡改和恢复。分别在索引前后模拟停写到任务提交之间的中断，重开回执库后连续恢复两次，核对进程标识、尝试数、原件哈希和临时文件。
- [工作台测试](../../packages/cli/tests/agent-trajectory.test.ts)用 Codex 诊断和 AGY 修复夹具核对分别审批、角色、撤销访问和禁止普通下载。宿主接口通过 [GEPA 消费测试](../../packages/cli/tests/consume_atif.py)核对两种格式的完整字节，[编译与留出测试](../../packages/cli/tests/workflow-rsi.test.ts)核对评测归属与留出拒绝。
- [SDK 一致性测试](../../packages/runtime/tests/test_atif_trajectory.py)覆盖具有相同成败结果的不同工具、长输出、异常、空输出、流式增量、明确的子 Agent 身份、缺失时间与部分末行。AGY 子会话仅有合成事件覆盖。尚未在 Linux 真机上验证。
