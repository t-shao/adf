# ADF 本机运行指南

[调试判断流程图](../architecture/scenarios.md#工作流调试) · [架构与扩展](../architecture/overview.md) · [历史版本复现](../engineering/legacy-archive.md)

## Workflow Host CLI

第一次使用可从[本机审批示例](quickstart.md)开始。构建后在仓库根目录用 `node packages/cli/dist/bin.js` 代替下文的 `adf`。本页只适用于两个内置模板。[工单脚本](../../benchmarks/workflow-ticket-import/langgraph/README.md)使用独立的 `--resume` 参数。

先准备模板与独立的宿主策略。下例假设使用 Shell 节点，`state` 路径尚不存在。宿主会在已有父目录下创建仅当前用户可访问的运行目录。

```sh
adf run --config template.yaml --data-dir state --policy owner-policy.json
adf status --data-dir state --policy owner-policy.json
```

| 看到的状态 | 下一步 |
|---|---|
| `waiting_approval` | 核对诊断或 Agent 执行内容，取当前 `approval.id`。用 `adf decide --data-dir state --policy owner-policy.json --approval ID --outcome approve` 批准，或将结果改成 `reject`。决定会直接推进图 |
| `pending` | 先确认原执行进程是否仍在工作。原宿主退出后，用 `adf resume --data-dir state --policy owner-policy.json` 继续。尚未作出的审批仍需人工决定 |
| `cancel_requested` / `cancel_needs_recovery` | 已禁止推进。按[取消步骤](#查看和取消)再次核实停写 |
| 模板终态或 `cancelled` | 检查[终态含义](../architecture/implementation.md#内置模板)和产物。新任务使用新目录 |

只有 `run` 接受 `--config` 与可选的 `--run-id`（默认 `workflow-run`，1 至 80 个英文字母、数字、下划线或连字符）。后续操作读取清单，不再解析原 YAML。保留原策略文件内容，哪怕只改空白也会改变摘要。更换 Runner 绑定或使用过期的审批 ID 会被拒绝。

### 模板和策略如何对应

| 配置 | 约束 |
|---|---|
| 公共字段 | `template`、`input`、`budget.maxIterations` 必填。输入在 `{text: ...}` 与 `{path: ...}` 中二选一，相对路径以模板所在目录为准。轮数为 1 至 64。可省略 `runMode` 或填 `debug`，`parameters` 仅允许空对象 |
| [bug-triage](../../packages/cli/src/templates/bug-triage.ts) | `reproduce` 和 `verify` 直接填命令，`diagnose` 和 `fix` 选择 Runner。诊断后有独立人工审核 |
| [compiler-opt](../../packages/cli/src/templates/compiler-opt.ts) | `generator` 选择 Runner，对应工作流角色 `generate`。`evalSpec` 固定验证器、测试集、参考输出、工具链与指标。可选 `routerThreshold` 控制早停。准备基线与复制胜者也要授权 |
| [宿主策略](../../packages/runtime/src/policy.ts) | 部署省略或填 `standard`。必填的 `trustedExecution` 按 Runner ID、版本和完整节点的 `nodeDigest` 匹配。可选的 `trustedEvaluators` 额外限制验证器内容摘要，空列表会拒绝所有评测器 |

普通命令使用 `executable`、`args` 和可选的 `timeoutMs`。在选择 Runner 的字段内，Shell 使用 `runner: shell-exec` 和嵌套的 `command`。Codex 使用 `runner: codex`、`prompt` 与匹配授权的 `executable`，见[节点构造器](../../packages/cli/src/templates/workflow.ts)。普通 Shell 不提供 Agent 或 Candidate 的沙箱边界，不能用于直接执行不受信的候选。AGY 和任意图代码均未开放。

**升级后使用全新目录。** 本版清单为 `workflow-manifest.json`（`adf.workflow-manifest/v1`）。回执库通过 SQLite 的 `application_id`（ADFR）和 `user_version`（1）标识格式。旧运行、stdio 服务及实验数据均不自动转换。使用新目录前先核实旧任务及其外部副作用，幂等键不跨目录去重。

### 本机 stdio

宿主在本机登记配置和策略，客户端按名称选择。握手使用 `adf.rpc/v1`、客户端信息和可选帧大小上限，无需声明 IR 版本。使用 [Python stdio](../../clients/README.md) 前确认握手能力 `capabilities.workflow = adf.workflow/v1`，方法使用 `workflow.*`，提交或审批响应丢失时用原幂等键核对已提交结果。

```sh
adf serve-stdio --registry profiles.json --data-dir service
```

服务根目录保存 `stdio-receipts.sqlite` 和 profile 绑定。实际运行位于 `service/runs/<runId>`。stdio 没有取消方法，需要从 CLI 或 Inspector 操作时使用该运行子目录与原 profile 对应的策略和程序绑定。重复提交或审批仅在原记录已完成时复用响应，收到 `driver_busy` 时先对账，勿更换幂等键重发。

### Agent 授权与审批

- 启动时传入 `--runner-executable codex=/absolute/path/to/codex`，使用真实文件的绝对路径。模板必须指定同一程序，宿主策略须按摘要授权所有步骤，并且只配置 Codex 的调试凭据。状态查询、审批和恢复都要传入同一参数。运行清单绑定策略和可执行文件内容，宿主必须具备真实 Agent 隔离能力。
- 每次调用前暂停。用 `adf status` 查看步骤、模型、权限、提示词、输入端口及信封摘要，核对后使用 `adf decide`，选择 `approve` 或 `reject`。启动前重新编译并比对摘要。批准诊断不代表批准修复，拒绝后结束运行且不派发当前任务。
- Inspector 也接受相同的程序参数。stdio 由宿主在 profile 中设置 `"runners": {"codex": {"executable": "/absolute/path/to/codex"}}`，请求方无权指定。三个入口共用同一套审批记录和进程监管。评测只接受本次运行中已提交且来源匹配的生成结果。

CLI 与 Inspector 共用 `--runner-executable ID=绝对路径`。每个 ID 只允许一次，宿主按准入表确定版本。策略文件中的 `debugCredentials` 按 ID 分组，例如 `{"codex":{"CODEX_HOME":"/private/owner/home"}}`。不要在模板或客户端请求中传入凭据。

Agent 审批使用 `kind: "agent_execution"`，通过 `runner` 携带 `id` 和 `version`，Inspector 在 `review.agent.runner` 展示同一身份。运行清单固定每个 Runner 的版本、路径和文件摘要。

### 修复验证的退出码

`bug-triage.verify` 约定退出码 0 表示验证通过，1 表示修复未通过，其他退出码使图以 `aborted` 结束，不重试修复、不写验证反馈。验证器须把依赖缺失、配置错误和脚本异常映射到 2 或更高的退出码。该约定也适用于未启用 Memory 的运行。配置 `nonZeroExitOutcome` 的 Shell 命令将退出码保留在新回执的可选 `exitCode` 字段。旧回执按原结果恢复，缺少退出码的 Shell 拒绝不生成新反馈。

### 跨运行反馈

在 Codex 的 `generator`、`diagnose` 或 `fix` 中声明 `memory.topics`，同时由 standard 宿主配置项目私有目录与允许的主题。详见[配置、SDK 和恢复说明](workflow-memory.md)。未声明时原有 `memories`、节点摘要与清单保持不变。启用后须授权带 `adfMemory` 输入的节点。清单增加可选 `memory`，状态返回项目内运行身份和各角色的快照摘要、条数与检索方式。审批的 `memories` 追加可读目录和全部可查详情。Codex 启动时只注入目录，详情由会话内工具按 ID 读取。

状态的 `memory.roles` 描述冻结内容，`memoryActivity` 单独汇总筛选、会话、读取、拒绝和本次反馈。后者可缺失，不能用于恢复、审批或验收。默认 Inspector 只展示计数和检索状态。显式开启审批才展示审批所需的正文。

### 选用已发布的 Prompt 和 Skill

Codex 的 `generator`、`diagnose` 或 `fix` 可填写 `release`，值为[项目 RSI](workflow-rsi.md) 返回的完整发布摘要。保留原始节点配置和宿主项目策略。新运行按工作流、角色和原始节点严格核验当前版本，将资产加入运行 CAS，并按解析后的节点重新检查 `trustedExecution`。未声明 `release` 的节点继续使用原始配置，不跟随最新版本。

运行清单的 `workflow.releases` 和状态的 `releases` 记录角色与版本的对应关系。审批会分别显示 Prompt、`skills` 和 `memories`。旧运行按固定清单恢复，回滚不改变在途审批。只有嵌入式受信宿主可以提案、发布或回滚，YAML、Web 和 stdio 没有这些操作。

### 查看和取消

`adf web --data-dir DIR --policy FILE` 在回环地址启动默认只读的 Inspector（接口前缀 `/api/workflow/`），使用宿主会话令牌。页面展示当前流程、状态、公开产物及最近 20 条进程回执。只允许下载本次运行已发布的摘要。审批视图显示步骤、模型、权限、输入、提示词与经验，隐藏策略和凭据路径。状态读取使用已提交的检查点和回执，不占用执行写锁。未确认回执不能证明进程仍在运行。

- `--allow-decisions` 只允许处理当前待审批项，要求令牌及精确同源。若响应丢失，先刷新状态，勿将旧决定用于其他步骤。
- 取消使用 `adf cancel --data-dir DIR --policy FILE`，或在启动 Inspector 时单独加 `--allow-cancel`。stdio 串行处理请求，在途请求阻塞时应使用 CLI 或 Inspector 取消。
- 宿主先记录取消请求，禁止后续审批与恢复，再停止已核验的进程组。只有确认停写后才标记取消完成。若仍待核实，可再次取消以复查。外部已发生的效果不会自动撤销。

### 编译器 Prompt 对照

内部对照由宿主构造计划和可信执行适配器。两侧从同一个准备完成后的持久化检查点进入独立线程。读取时核验检查点、已提交的候选与评测信封，硬门禁失败不得作为可比得分。重启只读取结果，不重复执行。此入口不支持任意历史图分叉。

使用动态反馈时，`CompilerPromptPairPlan` 与 `ExperimentPlan` 的 `memoryDigest` 固定同一份生成节点快照，并进入实验身份。受控分支要求只读快照，`EvaluationCandidate.memoryDigest` 应与计划一致。未计划的记忆、缺失快照或两侧摘要不同均拒绝比较。静态 Prompt、Skill 和 `memories` 继续由宿主锁定可变范围与其余控制量。

[GEPA 基准](../../benchmarks/gepa-compiler-prompt/README.md) 分离开发评测和留出对照。真实模式要求逐项审批 Codex 信封，保留预算账本和冻结负载。离线矩阵与 SQLite 夹具验证采纳、拒绝、硬失败和评测器失配。另有真实 OS 隔离下使用本地 Codex 夹具的 C++ 编译测试，两者均不验证真实模型账号。
