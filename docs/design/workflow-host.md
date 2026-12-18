# ADF 本机运行指南

[架构与扩展](../architecture/overview.md) · [历史版本复现](../engineering/legacy-archive.md)

## Workflow Host CLI

在仓库根目录构建后，可用 `node packages/cli/dist/bin.js` 代替下文的 `adf`。每次运行使用独立私有目录。选择 `bug-triage` 或 `compiler-opt` 模板，提供输入和节点配置，另用本机策略按摘要授权节点及评测器。配置示例见[CLI 测试](../../packages/cli/tests/workflow-cli.test.ts)。

默认执行文件型 Shell 步骤和受管评测器。Codex 须显式授权，AGY、任意图代码及非 standard 部署均不接受。

```sh
adf run --config template.yaml --data-dir state --policy owner-policy.json
adf status --data-dir state --policy owner-policy.json
adf decide --data-dir state --policy owner-policy.json --approval ID --outcome approve
adf resume --data-dir state --policy owner-policy.json
```

**升级后使用全新目录。** 本版清单为 `workflow-manifest.json`（`adf.workflow-manifest/v1`）。回执库通过 SQLite 的 `application_id`（ADFR）和 `user_version`（1）标识格式。旧运行、stdio 服务及实验数据均不自动转换。使用新目录前先核实旧任务及其外部副作用，幂等键不跨目录去重。

首次运行会固定运行身份、输入描述、步骤及策略。状态查询、审批、恢复和取消使用相同目录和策略。审批前从 status 读取当前 approval ID，过期审批或变更后的策略会被拒绝。恢复先核对任务回执，结果未知时不得自动重发。

### 本机 stdio

宿主在本机登记配置和策略，客户端按名称选择。握手使用 `adf.rpc/v1`、客户端信息和可选帧大小上限，无需声明 IR 版本。使用 [Python stdio](../../clients/README.md) 前确认握手能力 `capabilities.workflow = adf.workflow/v1`，方法使用 `workflow.*`，提交或审批响应丢失时用原幂等键核对已提交结果。

### Agent 授权与审批

- 启动时传入 `--runner-executable codex=/absolute/path/to/codex`，使用真实文件的绝对路径。模板必须指定同一程序，宿主策略须按摘要授权所有步骤，并且只配置 Codex 的调试凭据。状态查询、审批和恢复都要传入同一参数。运行清单绑定策略和可执行文件内容，宿主必须具备真实 Agent 隔离能力。
- 每次调用前暂停。用 `adf status` 查看步骤、模型、权限、提示词、输入端口及信封摘要，核对后使用 `adf decide`，选择 `approve` 或 `reject`。启动前重新编译并比对摘要。批准诊断不代表批准修复，拒绝后结束运行且不派发当前任务。
- Inspector 也接受相同的程序参数。stdio 由宿主在 profile 中设置 `"runners": {"codex": {"executable": "/absolute/path/to/codex"}}`，请求方无权指定。三个入口共用同一套审批记录和进程监管。评测只接受本次运行中已提交且来源匹配的生成结果。

CLI 与 Inspector 共用 `--runner-executable ID=绝对路径`。每个 ID 只允许一次，宿主按准入表确定版本。策略文件中的 `debugCredentials` 按 ID 分组，例如 `{"codex":{"CODEX_HOME":"/private/owner/home"}}`。不要在模板或客户端请求中传入凭据。

Agent 审批使用 `kind: "agent_execution"`，通过 `runner` 携带 `id` 和 `version`，Inspector 在 `review.agent.runner` 展示同一身份。运行清单固定每个 Runner 的版本、路径和文件摘要。

### 查看和取消

`adf web --data-dir DIR --policy FILE` 在回环地址启动默认只读的 Inspector（接口前缀 `/api/workflow/`），使用宿主会话令牌。页面展示当前流程、状态、公开产物及最近 20 条进程回执。只允许下载本次运行已发布的摘要。审批视图显示步骤、模型、权限、输入、提示词与经验，隐藏策略和凭据路径。状态读取使用已提交的检查点和回执，不占用执行写锁。未确认回执不能证明进程仍在运行。

- `--allow-decisions` 只允许处理当前待审批项，要求令牌及精确同源。若响应丢失，先刷新状态，勿将旧决定用于其他步骤。
- 取消使用 `adf cancel --data-dir DIR --policy FILE`，或在启动 Inspector 时单独加 `--allow-cancel`。stdio 串行处理请求，在途请求阻塞时应使用 CLI 或 Inspector 取消。
- 宿主先记录取消请求，禁止后续审批与恢复，再停止已核验的进程组。只有确认停写后才标记取消完成。若仍待核实，可再次取消以复查。外部已发生的效果不会自动撤销。

### 编译器 Prompt 对照

内部对照由宿主构造计划和可信执行适配器。两侧从同一个准备完成后的持久化检查点进入独立线程。读取时核验检查点、已提交的候选与评测信封，硬门禁失败不得作为可比得分。重启只读取结果，不重复执行。此入口不支持任意历史图分叉。

[GEPA 基准](../../benchmarks/gepa-compiler-prompt/README.md) 分离开发评测和留出对照。真实模式要求逐项审批 Codex 信封，保留预算账本和冻结负载。离线矩阵与 SQLite 夹具验证采纳、拒绝、硬失败和评测器失配。另有真实 OS 隔离下使用本地 Codex 夹具的 C++ 编译测试，两者均不验证真实模型账号。
