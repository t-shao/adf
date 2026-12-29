# 显式开发部署 · unisolated

独立 Workflow Host CLI 和外部注册的原生 LangGraph 图默认使用 `standard`。负责人可在非 root 账户与全新独占运行目录明确同意后选择 `unisolated`。标准预检失败不会自动回退。该选择不改变平台或宿主的权限限制。

## 风险与准入

负责人先阅读[专用部署风险文案](../../packages/runtime/src/policy.ts)或[本机登录风险文案](../../packages/runtime/src/local-codex.ts)。Agent 和 Candidate 直接拥有执行账户能触及的文件、网络与服务权限。恶意或错误输出可能修改工作区外文件、同意记录、回执和验证器。目录权限与摘要只能防止误用和漂移，无法对抗同一账户故意篡改。

- 专用部署使用部署方控制、可丢弃的专用受信开发环境。该账户不得接触个人凭据、其他项目、生产数据或管理套接字。若运行 Agent，仅提供该次开发专用、权限有限且可撤销的凭据。专用账户的用途和实际可达资源由负责人核实。
- 仅需本机 Codex 时，也可以[一次授权复用当前登录](#本机-codex-一次授权)。此选项有独立风险文案，只授权指定策略和登录来源。
- 仍按完整节点摘要、Runner ID 与版本、程序路径与摘要、显式凭据及验证器清单授权。Shell 只运行审过的宿主命令，不得借它代替 Agent 或 Candidate。Agent 逐次审批，工作流原有业务审批另行进行。登录 Profile、浏览器登录、会话归档、开发轨迹、项目 Memory、RSI、共享工作台及其预授权均不开放。
- `verified` 等状态只描述这次开发任务。禁止与隔离基线比较、用于隔离验收、自动学习或发布。标准系统门禁仍为 `pnpm test` 和 `pnpm test:candidate`。

## 材料授权

默认使用公开或合成材料。提交私有开发材料前，个人自有材料由权利人确认有权用于本次开发，组织或第三方材料须取得相应授权。内网位置、`consent.json` 和节点审批均不能替代数据授权。ADF 只核验执行策略与运行绑定，不判断材料密级，也不提供网络隔离。

- **提交前**由部署方核实材料、用途及执行器的授权范围。CLI 可能在节点审批前将输入保存到运行目录。只放入获批副本，按同一要求限制审批界面、输出、日志、归档和备份的访问与保留期限。
- **处理前**须就模型身份与端点、验证器、设备、数据外发、归档及保留另行取得相应许可，明确各接收方可处理哪些输入、输出和日志。由部署方通过账户、文件、网络和服务权限落实限制。仅批准本地处理时，只运行经审核的离线流程并在环境侧限制外发。无法确认授权或落实限制时，不提交材料。
- 运行恢复、审批和本地验证成功均不授予后续共享、发布或训练权限。重新使用材料前核对授权仍然有效。

## 本机 Codex 一次授权

同一台机器上重复运行已审阅的工作流时，可复用当前非 root 账户和现有 Codex 登录。只支持显式声明 `read-only`、从最终消息收集结果的 Codex Agent。这个设置表达任务意图，无法限制执行账户对文件、凭据和网络的访问。请先核实账户可达的资源、代理与模型端点都在获批范围内。

为每份策略单独创建私有目录（0700）。将已审阅的 `policy.json`（0600）放入其中，保留完整 `trustedExecution`，设 `deployment` 为 `unisolated`。下面仅展示策略中的凭据字段。

```json
{
  "debugCredentials": {
    "codex": { "CODEX_HOME": "/absolute/path/to/.codex" }
  }
}
```

`CODEX_HOME` 须为当前账户所有的规范绝对路径，禁止符号链接和其他用户写入。其下的 `auth.json` 须为当前账户的单链接私有普通文件（0600，非空，最多 1 MiB）。请确认该登录的实际服务身份和权限。ADF 不解析令牌，也不验证远端账号。

需要代理时只可在同一个 `codex` 对象中加 `"HTTPS_PROXY": "http://proxy.example:8080"`。使用规范的 HTTP(S) origin，不带用户信息、路径、查询、片段或显式默认端口。ADF 只传入经确认的配置，不保证流量一定经过该代理，也不校验代理实际运营者。策略不接受其他适配器、单独的 API Key 或额外环境变量。

```sh
adf authorize --policy "$OWNER/policy.json" --hours 8
adf run --config example.yaml --policy "$OWNER/policy.json" --runner-executable "codex=$CODEX" --data-dir run-1
adf run --config example.yaml --policy "$OWNER/policy.json" --runner-executable "codex=$CODEX" --data-dir run-2
```

示例中的 `CODEX` 指向已审阅的可执行文件绝对路径。外部工作流通过各自已登记的入口运行。

- **首次确认**时在交互终端检查风险、账户、策略、登录来源、代理和截止时间，输入 `AGREE`。默认 720 小时，可指定 1 至 720 整小时。这里只检查登录文件元数据。若文件刚被改写，CLI 会在展示授权信息前等待约一秒并重新检查。持续变化时拒绝授权。CLI 独占新建 `consent.json`，使用独立风险文案和 `agent` 范围。重复执行命令不会续期。
- **复用**时直接传原策略，使用全新运行目录。授权绑定宿主、系统 UID 和用户名、策略文件的真实路径和完整内容，以及登录文件版本。Linux 需要 machine-id，macOS 需要平台 UUID。登录文件替换、续期改写或更换代理都会使旧授权失效。升级前的专用部署同意书只适用于原部署。
- **执行**时仍逐次确认 Agent，保留原有业务审批。派发前核验同一文件描述符上的登录版本，只向该次私有工作目录暂存 `auth.json`，不复制个人配置，不回写续期。丢弃 Codex 标准输出和错误流，仍按契约保存最终消息产物。进程组确认停止后清理暂存目录。若中断后无法证明进程停止，应保护整个运行目录，核实外部副作用和残留登录文件。
- **撤销**用 `adf authorize --policy "$OWNER/policy.json" --revoke`。同级 `consent.revoked` 阻止后续派发，即使原策略已变或登录已删除也可撤销。授权变更与命令提交共用短锁。若提示忙，本次操作未完成，请重试。已提交给监督进程的命令需单独取消。
- **到期或撤销**后，保留原策略、同意书和撤销标记，可查询或取消旧任务。再次授权请使用新私有目录。旧运行的清单和同意书不能改写后继续执行。

## 专用环境中的手工授权与运行

1. 构建后运行 `pnpm isolation`，核实实际能力。它输出当前 `unisolatedConsent.riskTextVersion` 和 `hostFingerprint`，不授予权限。指纹沿用现有平台、内核及可用的 machine-id 摘要，不是硬件证明。
2. 负责人在独立私有目录（0700）中准备 `policy.json` 和同级 `consent.json`（均 0600、当前账户所有、普通单链接文件）。在已逐项审阅的宿主策略上仅增加 `"deployment": "unisolated"`，保留原有 `trustedExecution`、适用的 `trustedEvaluators`、`debugCredentials`。不得从工作流配置或环境变量选择部署。
3. 由负责人亲自填写下列同意记录。占位符无效。只列本次批准的能力，`agent` 允许相应 Agent，`candidate` 允许受管评测器执行候选。两者都需要时才同时列出。时间用 UTC，生效区间为 `[acceptedAt, expiresAt)`。记录是受文件权限约束的明示同意，不提供数字签名或独立身份认证。

```json
{
  "scope": ["candidate"],
  "operator": "<负责人>",
  "riskTextVersion": "<本机预检输出>",
  "hostFingerprint": "<本机预检输出>",
  "acceptedAt": "<YYYY-MM-DDThh:mm:ssZ>",
  "expiresAt": "<YYYY-MM-DDThh:mm:ssZ>"
}
```

4. 以[外部原生图](../../examples/registered-workflow/host.mjs)为例，使用该示例的精确节点策略。它仅复制公开文本，不会实际调用 Agent 或 Candidate。将 `OWNER` 指向上述私有目录，`RUN` 指向全新且尚不存在的独占目录。

```sh
node examples/registered-workflow/host.mjs run --config examples/registered-workflow/preset.yaml --policy "$OWNER/policy.json" --data-dir "$RUN"
node examples/registered-workflow/host.mjs status --policy "$OWNER/policy.json" --data-dir "$RUN"
```

审查输出后，使用同一入口、同一 `--policy` 和 `--data-dir`，以 `decide --approval ID --outcome approve` 或 `reject` 表达决定。恢复用 `resume`，停止用 `cancel`。运行自有图或官方样例时，均使用注册了对应图的启动程序（例如 `examples/registered-workflow/host.mjs`、`examples/bug-triage/host.mjs`、`examples/compiler-opt/host.mjs`）。用到 Agent 时每次带同一 `--runner-executable ID=绝对路径`，比如 `codex` 或 `agy`。不要使用 `--registry` 或 `web`。

## 审计、到期和迁移

**升级前**用旧版本和原同意文件取消未完成的非隔离运行，核实进程和外部任务已停止。缺少材料授权边界的旧 `riskTextVersion` 无效。现有包含该边界的专用部署同意书仍然有效。缺少有效同意书的原非隔离目录无法通过新版 CLI 查看、恢复或取消。保留受控归档，重新预检、审阅并明确同意后使用新目录。不要改写旧清单或仅替换摘要。

- `deployment.json` 绑定真实目录路径、有效同意内容和部署，摘要进入工作流清单与回执。CLI 状态、Agent 审批和执行信封标记 `deployment: unisolated`、`isolation: none` 及 `isolationLimits`。归档通过 `archive.deployment` 区分。历史标准 v1 目录保持原格式。
- 预览、执行及派发前复核同意。到期后保持原文件可查状态、读取归档或取消，不能新派发或恢复。到期不会终止已启动的进程。手工授权的专用环境撤销时先取消并核实停止，再移除同意文件。缺少文件、改变同意、移动目录或改变策略后不能重开。续期或切换模式请使用新目录，先核实上次执行的外部副作用。
- 直接使用 `prepareCompilerHoldout` 同样必须遵守隔离要求。已知非隔离的 worker 或产物目录在准备基线和写检查点前被拒绝。自定义 worker 缺少归档时仍由受信宿主负责核验其来源。
- 受管 Candidate 沿用独立入口，重建环境与工作目录，保留普通退出码，信号终止映射为 64，设置失败为 125。没有文件、网络或进程级隔离保证。
- [旧 Driver 归档](legacy-archive.md)曾支持此部署，当时的原生 v1 明确只开放标准模式。当前沿用 LangGraph 和原审批、回执路径，按 worker 操作选择部署，移除进程级 `configureUnisolated`。旧目录和缺失有效期的历史同意不能直接复用。
