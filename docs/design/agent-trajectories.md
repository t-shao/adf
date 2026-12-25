# Agent 交互轨迹与 ATIF 2.0

ADF 回执回答谁批准了哪次尝试、用了哪些输入、是否交付和评测。工具调用、返回、错误与可见对话统一读取 [ATIF 2.0](https://github.com/harbor-framework/atif/blob/8fae085020bd737a3fc712cfbcae032cb8433c49/spec/v2.0/SPEC.md)。由同一次尝试关联两者。OTel 可选，只用于实时观测。[本机实测与限制](../engineering/agent-trajectory-acceptance.md)

```mermaid
flowchart LR
    H["Workflow Host<br/>节点授权与审批"] --> W["Compiler · WorkerPort<br/>受管进程与 OS 隔离"]
    W --> C["Codex exec --json"]
    P["可选 · Mac 专用登录<br/>一次授权，本机只读复用"] -. 节点和策略匹配 .-> L
    W --> L["AGY 登录检查<br/>每次全新 HOME，丢弃登录输出"] --> A["AGY transcript_full.jsonl<br/>以 CLI 会话标识核对归属"]
    C & A --> S["停写后核对原件<br/>SHA-256 · 尝试索引 · CAS"]
    W --> R["ADF 回执与产物<br/>评测 · 恢复 · 版本"]
    W -. 可选 .-> O["OpenTelemetry"]
    S & R --> B["Run Archive<br/>核对运行、尝试与授权"]
    B --> T["本机 ATIF SDK<br/>按需归并并校验"]
    T --> D["Inspector / GEPA 宿主接口<br/>ATIF 与可选开发评测"]
```

## 启用与限制

1. 使用 [standard 部署和模板](workflow-host.md#workflow-host-cli)。`codex@1` 和 `agy@1` 由宿主分别绑定程序、版本、文件摘要、节点摘要与凭据。授权一个 Agent 不授予另一个 Agent 权限。
2. 在需要记录的 `generator`、`diagnose` 或 `fix` 节点设置 `trajectory: development`。下面是 AGY 的节点片段。若只需运行，可省略最后一行。

```yaml
generator:
  runner: agy
  executable: /absolute/path/to/agy
  prompt: 读取 baseline。将符合要求的完整源文件写入 candidate。
  permissions: workspace-write
  browserLogin: true  # 仅在按尝试登录时设置
  trajectory: development
```

3. 所有者在私有策略文件中单独加入顶层 `"allowDevelopmentTrajectories": true`。关闭时删除该字段和节点的采集字段。复核含采集范围的完整节点摘要，更新 `trustedExecution`、评测许可及适用的预授权。默认逐次审批。模板、远程请求或 Agent 均不能单方开启。
4. 在 `run`、`status`、`decide`、`resume` 和 `cancel` 使用相同的 `--runner-executable agy=/absolute/path/to/agy`。混用时另传 Codex 的绑定。工作区或 stdio 由宿主登记 `runners`。每个角色仍需独立核准。
5. 只用于已获准保留全文的开发数据。留出计划拒绝带采集配置的节点，验证端也不继承开发采集许可。独立留出模板省略该字段并重新核准。不得把测试集标为开发数据，也不要将原件交给模型或上传到观测服务。

### AGY 的独立凭据

AGY 仅开放 `workspace-write` 和文件交付，同时要求 OS Agent 隔离及 CLI `--sandbox`。进程使用独立的临时 HOME。只读内联、动态 Memory、人工建议和 RSI 文本资产仍限 Codex。默认使用 `json`，采集时使用 [`stream-json`](https://antigravity.google/docs/cli/headless/) 读取本次会话标识和终态。交互原件取自同一会话的完整原生记录。通过终态与产物校验后才提交。

`debugCredentials.agy` 由本机所有者单独设置。参见 [Google 登录说明](https://antigravity.google/docs/install/?tab=cli) 和 [CLI 参数](https://antigravity.google/docs/cli/reference/?app=antigravity)。

Mac 上的 AGY 1.5.31 在空白 HOME 内不能复用日常终端的登录，ADF 不探测日常账号。保留原适配器的显式密钥和 `AGY_HOME` [固定文件清单](../../packages/runtime/src/execution/agy-toolchain.ts)。请勿指向日常主目录或复制登录材料。

### 复用本机专用登录

每台机器用已有 Google 账号单独授权，无需 API Key。先构建 ADF，安装受支持的官方 AGY，再由本机所有者运行[注册脚本](../../scripts/agy-profile.mjs)。不要跨机器传递登录文件或沿用其他机器的 ID。

| 宿主 | 注册要求 | 所有者私有目录 |
|---|---|---|
| macOS | Seatbelt，核验 Google 代码签名，跟随浏览器完成登录 | `~/Library/Application Support/ADF/agy-profiles/<UUID>/` |
| Linux | glibc 发行版、非 root 用户、Bubblewrap 和支持 seccomp 通知及 CONTINUE 的内核。使用私有交互终端，按 `agy login --no-browser` 的提示在浏览器授权，直接向 AGY 回填授权码。禁止管道和重定向 | `~/.local/share/adf/agy-profiles/<UUID>/` |

Linux 暂限官方 AGY 1.6.4 x64 和 ARM64 的[固定程序摘要](../../packages/runtime/src/execution/agy-profile.ts)。文件须归本机所有者或 root 所有，禁止组和其他用户写入。升级或换用其他构建前须重新核验官方发行包并更新允许清单。Linux 已完成[无凭据验证](../engineering/agent-trajectory-acceptance.md#linux-专用登录验证)，尚未实测 Google 登录和模型调用。

脚本在独立沙箱中给登录预留五分钟。仅当注册和新沙箱的状态检查都通过后才返回授权 ID，检查失败会清理本次新建的目录。请勿录屏、记录终端或分享登录链接、授权码、登录文件。

```sh
node scripts/agy-profile.mjs login "$(command -v agy)"
```

将输出的本机 UUID 同时填入下列两处，再核准该节点的新摘要与适用的角色预授权。UUID 用于选择登录，不含 Google 账号信息。不要把账号文件路径填入工作流。以下值仅为格式示例。

| 位置 | 设置 |
|---|---|
| AGY 节点 | `loginProfile: 11111111-1111-4111-8111-111111111111`，省略 `browserLogin` |
| 私有策略的 `debugCredentials.agy` | `{"AGY_AUTH":"profile","AGY_PROFILE":"11111111-1111-4111-8111-111111111111"}`，不混用其他凭据 |

每个角色仍走既有审批或明确的预授权。使用新工作目录和新 HOME，只有通过核验的 AGY 在本次隔离内运行 `login --status`，成功后才启动模型。状态检查限时 15 秒，允许正常服务联网，关闭输入并丢弃输出。失败时停止，不弹出浏览器、不改用日常账号、不申请新密钥。恢复已有回执无需再次调用模型。

登录目录与仓库、任务、CAS 和回执分开。ADF 核验程序，只为登录文件记录元数据指纹，不读取、复制或导出登录材料。使用前复核程序、目录归属、权限和指纹。每次只读引用[固定清单](../../packages/runtime/src/execution/agy-profile.ts)中的两个文件。若布局不符，拒绝复用。不会带入引导缓存、全局设置、历史会话或插件。

Seatbelt 逐个授权读取。Linux 用 Bubblewrap 将两个文件分别只读挂载到现有 Agent 沙箱中，[进程限制](../../packages/runtime/native/agent-no-children.cpp)只对专用登录生效，允许 CLI 建立线程，禁止派生进程和替换程序。两端均不接受额外读目录。AGY 仍启用 `--sandbox`，用[工具权限](https://antigravity.google/docs/permissions/)明确禁止命令、MCP、网址访问和读取登录目录、临时 HOME、设置文件。授权进程本身必须能使用登录，工具约束仍依赖受信 CLI 执行。任务的会话和缓存随临时 HOME 清理。仅限受信宿主上明确授权的节点。请把专用目录纳入本机敏感数据和备份管理，不要将它添加到项目或归档。

所有者可在新沙箱里检查可用性，或停止后续复用。将命令中的 `ID` 换成注册时的 UUID。

```sh
node scripts/agy-profile.mjs check "$(command -v agy)" ID
node scripts/agy-profile.mjs disable ID
```

本机没有自动过期清理。停用只阻止新尝试，不中断已启动的进程，也不注销日常账号或撤销 Google 侧授权。需要立即停止时先取消在途运行。Google 撤销授权、会话到期、文件变更或程序路径改变时，先检查状态，必要时重新注册并更新两处授权。长期保留不保证 Google 会话永久有效。

### 一次浏览器登录

在有本机浏览器的 Mac 上，可用已有 Google 账号，不需要申请 API Key。先核对本机 AGY 的官方来源和签名。需要在两处同时选择此模式。

- 节点设 `browserLogin: true`，重新核准包含该字段的节点摘要。是否记录开发轨迹由 `trajectory` 单独控制。
- 所有者的私有策略设 `"debugCredentials": {"agy": {"AGY_AUTH": "browser"}}`。同一个 AGY 凭据项不可再指定密钥或目录。

两者不符时在审批前拒绝。浏览器登录强制逐次审批，即使该角色已有预授权。批准后，受管进程在同一次尝试里依次执行官方 `agy login`（最多 5 分钟）、`agy login --status`（最多 15 秒）和任务命令。登录和检查使用模型进程相同的临时 HOME 与 OS 隔离。该模式在 macOS 上另禁止执行 `/usr/bin/security`，防止钥匙串助手在登录命令退出后继续驻留。没有放开文件、网络或执行权限，也不自动切换登录模式。

登录和检查的标准输入、输出与错误均关闭。它们不产生交互原件，也不能充当任务成功回执。登录或检查失败不调用模型。取消、超时与恢复遵守原进程停写规则。确认停写后清理临时 HOME，恢复已有尝试不会再次发起登录。未能确认停写时须先完成对账或取消。删除临时目录不会撤销 Google 侧的授权，也不注销日常账号。

### 原件、授权与保留

- 采集实际送入的提示词及唯一的交互原件。Codex 保存 `exec --json` 的 stdout。AGY 保存 `transcript_full.jsonl`。可能包含输入源码、工具参数、返回正文、路径、CLI 记录的推理内容或机密，**没有自动脱敏或加密**。对授权范围内的数据完整留存。AGY 的 stderr 和采集模式的 stderr 均丢弃。不会读取私人会话目录、补写隐藏推理或推测未观测的行为。
- AGY 的[采集器](../../packages/runtime/src/execution/agy-transcript.ts)先核对 64 KiB 以内的 `init` 首行、工作目录、会话 UUID 及可用的终态会话标识。确认停写后，仅在这次临时 HOME 内的固定布局查找 `brain/<本次 UUID>/.system_generated/logs/transcript_full.jsonl`。必须恰有一个匹配的普通文件，拒绝链接、其他会话和精简版记录。无法证明归属或无文件时返回 `unavailable`，不改用 stdout 或最近修改的文件。成功和取消共用此路径。
- Supervisor 逐块计算字节数和 SHA-256。每次最多保存 16 MiB 原件，超限仅记总量及摘要，不留截断前缀。AGY 原生文件超过 256 MiB 时拒绝读取并标为 `unavailable`，避免稀疏文件耗尽处理时间。交付判定独立进行，AGY 终行仍有 4 MiB 上限。写入者停下后，按运行、尝试、启动标识、信封与 Runner 复核，原件进入本机私有 CAS，回执库复用原有索引。受保护的临时文件在归档后清理。异常中断可能留下临时文件，只在确认停写后清理。
- 轨迹随本机运行目录保留，无自动过期。由所有者控制目录权限、备份和删除周期。删除前核对运行已停及恢复、审计需要，按整个运行的保留策略清理，不逐个删除可能被其他产物引用的 CAS 对象。
- 失败、超时和取消也可留存，缺少可信停写证据时不开放。读取不会启动 Agent、补发任务或改写回执。旧 `archiveSession: true` 的有限摘要保留兼容读写，不能与开发轨迹同开，不能转成缺失的事件。
- `task.evidence` 控制已登记工作区的归档访问。浏览器、stdio、常规产物下载、Memory、OTel 和默认 GEPA 请求均不增加原文入口。下面的读取器与存储本身属于受信宿主，不向不受信的调用者开放。

## 按尝试读取

仅本机读取器需要 Python。使用 Python 3.12 或更高版本，在工作树外准备受信虚拟环境，执行与恢复不依赖它。

```sh
python3 -m venv "$HOME/.venvs/adf-atif"
"$HOME/.venvs/adf-atif/bin/python" -m pip install -r packages/runtime/python/requirements-atif.txt
```

[Run Archive](run-archive.md) 的 `attempts()` 分页返回尝试。使用实际生产和评测尝试 ID，不能按轮号、内容相同或时间接近猜测。工作区使用 `withRunArchive({ registry, dataDir, runId }, project)`。独立 CLI 运行使用下面的入口，遇到登记任务会拒绝。

```ts
import { withCliArchive } from '@adf/cli'
import { readDevelopmentTrajectory } from '@adf/runtime/host'

const view = await withCliArchive({ runId, dataDir, policyPath, runners }, archive =>
  readDevelopmentTrajectory(archive, attemptId, {
    python,               // 由宿主选定的绝对路径
    evaluationAttemptId,  // 可省略，尤其在失败、取消或诊断场景
  }),
)
if (view.status === 'available') {
  // view.atif 为标准 ATIF JSONL Buffer。只在授权本机进程内使用。
  // view.evidence 为 ADF 尝试信息。可选 view.report 指向已核对的评测产物。
}
```

[读取器](../../packages/runtime/src/host/trajectory.ts)校验同次运行、清单、`generate` 与 `evaluate` 角色、候选实际消费关系、两端成功回执及评测归因和门禁结果。指定错误的评测或跨运行尝试会抛错。GEPA 适配器可将 `view.atif` 原样作为 `EvaluationBatch.trajectories` 的一项，将匹配的开发报告放入 `outputs`。仅在开发集上构造反思数据。Inspector 使用相同内容，无需分别解析两种 CLI。

| 结果 | 含义 |
|---|---|
| `available` | SDK 已校验标准轨迹。原始输出即便没有 Agent 步骤也可能含终止错误 |
| `not_captured` | 有输入索引，本次未选择开发采集 |
| `unavailable` | 旧记录没有输入索引，或原件缺少可信封存记录 |
| `empty` / `oversize` | 确实观测到 0 字节，或超出采集上限。返回宿主观测信息、实际总量和摘要 |
| `sdk_unavailable` / `conversion_failed` | 缺少指定解释器或 SDK，或转换失败。最多 65,536 个事件、30 秒、64 MiB 输出，不回显原始异常 |

需要复核原件时，受信所有者可使用 `archive.trajectorySource(attemptId)`，仅 `captured` 返回原始字节、可用的提示词和关联信息。损坏、归属不符和跨运行访问均拒绝。

## 映射与已知差异

[本机转换器](../../packages/runtime/python/atif_trajectory.py)复用同一版本的 [ATIF Python SDK](https://github.com/harbor-framework/atif/tree/8fae085020bd737a3fc712cfbcae032cb8433c49/sdks/python)。每次尝试只持久化一份原件。复用官方的事件转换、归并、动作标准化与校验，不向 SDK 传入用户会话目录。重复读取同一份证据时字节一致，不保存第二份转换结果或维护额外的 SQL、Protobuf 格式。

| 来源 | 处理 |
|---|---|
| ADF | `session_id` 对应运行，根 `trajectory_id` 对应尝试。`meta.extensions["org.adf.evidence"]` 关联角色、原件和提示词摘要、程序版本、运行与信封、宿主实测时间和退出信息。实际提示词作为 user 步骤 |
| [Codex exec](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/exec/src/exec_events.rs) | 复用官方 Codex 转换器，补足可观察的空输出、拒绝、缓存写入和协作调用等差异。工具名、参数、输出与错误分别保留，MCP 缺少返回时不将错误对象当作正文 |
| AGY | 新运行用官方 `antigravity-cli` 转换器从内存读取原生字节。实际模型来自记录。只有所有记录的时间均可用且不含 epoch 默认值时才保留事件时钟。工具返回头提供成对时间且位于调用区间内时，工具按实际创建时间起算，模型步骤保留原时间。时间缺失时仅保留 ADF 观测窗口。终态以同一 CLI 的结果和停止信息校正。只读兼容早期 `stream-json` 归档，按原步骤编号关联工具与返回，输入总数计入缓存读取 |
| 工具关联 | 上游按顺序匹配无调用 ID 的并行返回。步骤编号逆序时拒绝转换。能确认调用 ID 或唯一相邻调用时，保留显式空字符串，缺少输出时不将错误消息填入返回正文。AGY 的 `SYSTEM` 和实测 `MODEL/GENERIC` 返回均适用。存在歧义时需复核原件 |
| 不完整记录 | 失败或中止时标明无法解析的末尾片段字节数，保留原始流。缺少事件时钟则不输出事件时间、推算耗时或虚构的模型。请求模型只列为请求信息 |
| 分支与恢复 | 只对显式子会话建立父轨迹和可用的父动作关联。工作流分支、重试、版本和恢复以 ADF 清单及回执为准。没有原生依据时不推测 Agent 内部的分叉、重试、回退或压缩 |

SDK 对某些新事件的支持有限。未映射信息应从原件核对。工具成功、CLI 终态和 ADF 任务验收分别判定，不能彼此替代。
