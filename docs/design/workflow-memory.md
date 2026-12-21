# 跨运行反馈与按需 Recall

[Workflow Host](workflow-host.md) 和 [JS/TS 宿主 API](../../packages/runtime/src/host/index.ts) 共用同一条路径。开发评测产生可追溯的事实，下一次运行按需复用。只启用本地记录时，依赖是现有的 SQLite 和运行 CAS，无需模型、向量库或后台进程。LangGraph 仍是唯一的流程调度器。

## 启用本地反馈

在现有 `compiler-opt` 模板中为 Codex 声明主题。也可在 `bug-triage` 的 `diagnose` 和 `fix` 上分别声明。角色从节点推导，互相独立。

```yaml
generator:
  runner: codex
  executable: /absolute/path/to/codex
  prompt: 优化输入内核并保持逐项等价。
  memory:
    topics: [integer-matrix, prefix-sum]
```

在原有 standard 宿主策略中添加以下字段。standard 规定隔离方式，内置 Workflow Host 仍使用 `debug` 运行模式和原有审批流程。使用项目专属的私有目录，各次运行仍使用不同的 `--data-dir`。主题必须在允许列表内。工作流和 RPC 不能选择目录、提供方、额度或密钥。

```json
{
  "memory": {
    "project": "numerical",
    "directory": "/absolute/path/to/private/project-memory",
    "topics": ["integer-matrix", "prefix-sum", "arm64"]
  }
}
```

首次启用需要重新计算并批准带 `adfMemory` 必填 JSON 端口和主题的完整节点摘要。后续记忆变化只改变输入、信封及审批绑定。原有 `memories: [字符串]` 是静态资产，仍逐项全文注入。未声明 `memory` 时不打开项目库、不启动工具，旧节点和运行清单不变。

可选的 `memory.limits` 控制各角色目录和每次 Agent 会话。所有字节数按 UTF-8 计算。放不下时跳过整条记录，避免展示无法读取的详情。

| 字段 | 默认值 | 允许范围 | 用途 |
|---|---:|---:|---|
| `entries` | 5 | 1–20 | 目录条数 |
| `catalogBytes` | 2048 | 256–8192 | 含使用说明的目录字节数 |
| `recallCalls` | 3 | 1–10 | 每个会话的查询次数，含拒绝的调用 |
| `recallBytes` | 8192 | 512–65536 | 每个会话累计可读的详情字节数 |

## 一次运行的读写边界

1. 宿主先校验策略、可执行文件和节点。运行开始时分配项目内唯一身份，避免不同目录的默认 `workflow-run` 相互覆盖。宿主在远端查询前固定本地记录的最大序号。查询不持有数据库事务。返回后，所有角色在同一个只读事务中选择该序号以内仍然有效的证据。查询期间撤回或纠正的来源会被排除，新增记录在下次运行可见。仅接受同项目、同工作流、同角色、至少一个共同主题的历史反馈。主题用于相关性筛选，需要隔离的数据应使用不同项目。
2. 显式纠正优先。本地记录按同一输入摘要、更多相同主题、较新的反馈排序。与可用的语义命中交替选取、按正文去重。已知输入摘要时，目录会标明事实来自相同还是不同的输入。单来源建议附在对应事实详情中，多来源归纳排在对应轮次的事实之后。模型文字始终标记为建议，保留来源和不确定性。
3. 每个角色的目录和全部可查内容写入本次 CAS。`adf.workflow-manifest/v1` 的可选 `memory` 保存 `adf.memory-run/v1` 身份与各角色快照摘要。回执库沿用现有格式固定清单摘要。`status.memory` 显示项目内运行 ID、角色摘要、条数和检索方式。审批人可核对静态资产及动态目录和详情，修改清单、快照或信封会使审批失效。
4. Codex 启动时只收到动态目录，例如 `M1 fact [来源前缀] ...`。有可查条目时，本次受管进程获得独立回环 MCP 服务 `memory` 的只读工具 `recall({"id":"M1"})`。工具只接受目录 ID，不接收自由查询、文件名或服务地址。详情文件不放进 Agent 工作区。服务随进程关闭，`memory-recall.jsonl` 在运行目录记录尝试、信封、快照、来源、返回摘要和字节数，不记录临时 URL 或凭据。
5. 每条已验证开发反馈先写入项目目录的 `memory.sqlite`。同一事件重放复用原记录，内容冲突被拒绝。后续迭代、审批和恢复只读既有快照。新运行可读取新反馈，无需等待原运行结束。状态查询、审批重放和 Recall 均不执行远端检索。

`compiler-opt` 在核验候选来源、评测报告、目标和回执一致后记录通过或失败、目标分数、候选与 EvalSpec 摘要和报告来源。`bug-triage` 在[验证器明确返回通过或拒绝](workflow-host.md#修复验证的退出码)后向已启用的角色分别记录修复结果。其 `reportDigest` 标识由验证尝试、信封、候选、诊断及结果构成的规范化回执投影。修复通过不证明诊断中的所有文字正确。基础设施错误、审批拒绝、未知结果、原始日志、候选源码、诊断正文和留出数据不进入自动反馈。默认只记录目标指标。

## 关联实现策略与评测结果

仅对 `compiler-opt.generate` 启用。受信 verifier 在实际候选中检测到特征后，把相应标记写入评测报告的 `metrics`。例如，评测器用隔离环境中的 Clang 检查活动函数的语法树，发现显式 NEON 向量类型。报告可同时给出 `{"speedup":0.97,"adf.strategy.explicit-neon":1}`。应在主题中说明场景，例如 `[arm64, histogram, low-nibble]`。启用方式是在宿主 `memory` 下增加允许的名字。

```json
{
  "strategyMetrics": ["explicit-neon", "multi-bank-counters"]
}
```

- 名字匹配 `[a-z][a-z0-9-]{0,47}`，允许 1–12 个不同名字。只有完整键 `adf.strategy.<名字>` 的数值等于 1 且与目标指标不同才采纳。缺失、0、其他值和未授权键不产生标签。修改 verifier 后须按原有流程固定 EvalSpec 并授权。
- 只认受信 verifier 的检测结果。提示词要求、Agent 自述和编译器诊断都不会自动成为策略证据。检测器须随评测任务定义，并在原有 Candidate 隔离边界内处理不受信的代码。没有命中只能说明检测器未观察到该特征。
- 静态标记表示代码中存在某种结构。它可能位于备用分支，也可能因通过指针传给辅助函数而漏检。若要声称某类输入实际执行了该策略，需在相同输入上验证执行路径。另用独立的 EvalSpec 收集覆盖率或使用受信探针，检查输出并关联原候选摘要。插桩结果不得混入原始性能测量。见[热点直方图的复核](../../benchmarks/memory-hindsight/README.md#稳定资产验收)。
- 命中后，目录摘要包含结果与策略名，事实正文明确结果针对整个候选。通过和被拒绝的候选均可留下反馈。每次自动评测都会记录 EvalSpec。未标注策略时，宿主按文档 ID 单独关联评测规格，保留原 v1 文档和去重身份。命中后，`exportDevelopment` 返回的 `implementation` 包含 `candidateDigest`、`generatorEnvelopeDigest`、`evalSpecDigest`、`strategies`。自动记录还包含 `measurement` 中的 `hardPassed`、`metric`、`direction` 和报告里存在的 `value`。配合 `runId`、`attemptId` 和 `reportDigest` 可回查原始评测。自定义多次评测汇总可省略单次 `measurement`，宿主负责核验关联。
- 策略授权随角色快照固定。缩小授权后，新运行和开发证据导出会排除含已撤销策略的整条记录，依赖这些记录的建议也不可用。恢复旧快照需要原绑定。旧记录不自动改写。重放旧版未标注的自动评测时，核对原事件、报告和事实投影，返回原文档 ID。

启用下文的 Hindsight 后，宿主发送带主题、策略名和结果的事实投影。内置适配器为策略事实附加由主题集合、输入摘要和 EvalSpec 摘要计算出的工作负载标签，使用 `observation_scopes: combined`。服务端开启 observations 后可在同一场景内归纳多份实现。召回仍可匹配其他输入，宿主逐条检查来源。可在独立 bank 的归纳任务中要求同时保留较快、较慢和验证失败的候选，明确基线与度量方向，避免将共现当成单个策略的因果效应。宿主不会自动更改已有 bank 的配置。见[跨任务对照](../../benchmarks/memory-hindsight/README.md#跨任务对照)。

## 嵌入式宿主

`MemoryHost.open` 打开项目记录。以下片段假设宿主已准备生成节点、评测节点、运行 CAS 和授权策略。构造模板节点时已经应用过 `memory` 声明的，直接使用现有节点即可。

```ts
import {
  MemoryHost, MemoryRun, withMemory, createHostCompiler, compilerOptWorkerOperations,
} from '@adf/runtime/host';

const generate = withMemory(nodes.generate, { topics: ['integer-matrix'] });
const project = MemoryHost.open(owner.memory);
try {
  const request = {
    runId: projectRunId, workflow: 'compiler-opt',
    taskDigest: source.digest, roles: { generate },
  };
  const memory = await project.freeze(request, runBlobs);
  const compiler = createHostCompiler(runBlobs, runners, memory);
  // 将 memory.manifest 纳入持久化的运行清单，授权 generate 的完整摘要。
  // 由宿主使用 compiler 构建 WorkerPort，审批时展示 memory.preview('generate')。
  const worker = makeApprovedWorkflowWorker(compiler, memory.manifest);
  const operations = compilerOptWorkerOperations(
    worker, runBlobs, { ...nodes, generate }, { memory },
  );
  await runGraph(operations);
} finally {
  project.close();
}
```

`makeApprovedWorkflowWorker` 和 `runGraph` 代表嵌入方已有的宿主与图调用。完整实现见 [内置宿主](../../packages/cli/src/workflow-host.ts)。自定义节点可在预览前使用 `memory.bind(step)`，预览、执行和恢复必须使用同一绑定。自定义受信 Agent 适配器可用 `memory.session(role, audit).recall(id)` 读取本次详情，每个进程只创建一个会话。

可写恢复使用 `project.resume(request, manifest, runBlobs)`。宿主核对本地冻结记录、提供方身份、作用域和每个角色的快照摘要。项目库缺失、外发目标改变或同一作用域内替换了快照都拒绝写入。内置宿主延迟到实际反馈时执行 `project.assertFrozen(request, manifest)`，因此项目库不可用时仍可查看审批及状态。写入失败时，修复原库后再恢复，已经完成的执行复用回执。

仅需读取时可直接 `new MemoryRun(owner.memory, request, manifest, runBlobs)`，无需打开项目库。嵌入方须自行验证持久化清单的身份并固定审批绑定。

对自定义受信评测，宿主可用 `project.observe({partition: 'development', workflow, role, topics, runId, reportDigest, summary, fact})` 写入已审核投影，返回文档 ID。可选的 `attemptId` 用于同一执行尝试的去重，`taskDigest` 用于相同输入的优先级。对没有策略标签的评测，可以一并传入 `attemptId` 和 `evalSpecDigest`，将该规格排除在留出样本外。该关联与事实在同一事务内写入，不改变导出文档的摘要。

使用复合输入时，Workflow Host 将 `taskDigest` 绑定到完整输入，同时为开发反馈记录入口内容的 `sourceDigest`。嵌入式调用方也可提供这两个摘要。入口关联只保存在本地，用于排除已见源码，禁止为同一任务换绑入口。撤回记录不清除此关联。历史记录没有关联时无法从复合摘要还原源码，重放相同反馈可补充索引。宿主须验证原始回执及分区，SDK 无法识别被误标为开发数据的正文。

- `await project.correct(id, {runId, reportDigest, summary, fact})` 接受一条有来源的用户纠正。宿主为明确的用户输入保留原件并提供摘要。替代项继承原作用域，原件留作追溯。
- `project.retract(id, reason)` 撤回失效证据。后续快照同时排除依赖它的建议。已有运行仍使用已批准的快照。撤回不删除远端副本。
- `project.exportDevelopment({workflow, role, topics})` 导出有效开发事实和纠正、文档 ID、来源、`evidenceRunIds` 及内容摘要，不导出模型建议。此接口可供 RSI 使用，没有发布权限。
- `project.inspect(id)` 供所有者追溯来源。返回原文档、传输状态、`retired` 和已绑定的 `evalSpecDigest`。外发时还可读到 `providerId`、已受理的 `operationId` 和已有的 `reconciliation`。有效记录的 `retired` 为 `null`，纠正后指向替代文档，撤回后保留原因。审计读取仍受当前主题与策略授权约束。

## 工作台追溯与纠正

`adf web --registry profiles.json --data-dir workspace --allow-memory` 开启「改进」页。默认不提供这个入口。工作区按本机登记的工作流、角色和完整主题集合列出仍有效的开发反馈，每页 25 条。可从来源运行查看交付结果，从任务详情的「追溯经验与反馈」查看当时可用的目录、单项读取次数、模型建议及其不确定性。历史目录可包含后来撤回的内容。阅读次数不证明采纳，策略标记只证明评测器观察到该实现特征。

- 在同一命令上追加 `--allow-feedback` 才允许纠正和撤回。浏览器只提交范围标识、已有记录、动作和文本。宿主重读本机注册并核对精确作用域。纠正保留原文，另记一条人工反馈，继承任务与主题，不继承成绩或实现标签。重复提交同一纠正使用同一事实摘要。撤回必须说明原因。已有任务和已发布资产保持不变。
- 已配置 Hindsight 外发的项目会按策略同步纠正。撤回只切断后续本地引用，不删除远端记录。请勿把秘密或留出内容填入纠正。
- 嵌入方使用 `MemoryHost.view(policy)` 打开已有项目，使用 `records(selection, offset, limit, runId?)` 查询当前页并在用完后关闭。每页最多 100 条，按新到旧排序。只读连接不初始化项目、不建表、不访问提供方。运行快照要先核实清单，再用 `readMemoryCatalog(blobs, role, digest)` 读取，按角色、快照、条目内容和来源核对审计记录。缺失、截断或异常日志不会参与评测或恢复。

## 排查记忆是否生效

先查看 `adf status` 或 Inspector。两个视图都从运行目录读取，无需连接项目库或 Hindsight。

| 要确认的事项 | 宿主状态中的依据 |
|---|---|
| 本轮提供了什么 | `memory.roles[role]` 固定快照摘要、`retrieval`、目录条数、建议数和纠正数。检索方式为本地、查询提供方或失败回退 |
| 哪些结果没被采用 | `memoryActivity.roles[role].selection` 汇总提供方返回、不合法、未核实来源、参与排序、重复和超预算次数。一次候选可能尝试不同长度，不能把计数相加当作总条数 |
| Agent 是否真的读了详情 | `sessions`、`listed`、`queried` 按执行尝试去重。`reads` 和 `bytes` 统计成功返回次数和 UTF-8 字节。`refused` 细分未知条目、调用额度和字节额度。列表可见、读到详情、落实策略分别需要不同证据 |
| 本轮留下了什么 | `feedback` 按文档去重，`uncertain` 是写入时外发尚未确认的数量。项目当前状态另查 `project.retentionCounts()`，仅统计有效记录 |

宿主将筛选和反馈元数据尽力追加到私有的 `memory-events.jsonl`。工具访问先写入必需的 `memory-recall.jsonl` 审计，再返回详情。汇总每个文件最多读 2 MiB。旧运行缺筛选记录、文件过大或损坏时 `partial` 提示数据可能不全。缺少可选日志不会阻塞执行，计数为零也不能排除丢失的事件。审批和恢复仅依赖原有清单、回执、检查点与 CAS。

嵌入方可用 `MemoryHost.open(policy, provider, observer)` 接收 `selection`、`feedback`、`confirmed`、`retracted`。观察者异常不改变已提交结果。使用 `recordMemoryActivity(runDir)` 和 `readMemoryActivity(runDir, manifest)` 可复用相同的运行视图。会话审计仍由 `memory.session(role, audit)` 独立处理。可选[追踪](../engineering/tracing.md)只输出阶段、计数、耗时和有限状态。

## 可选 Hindsight

在宿主的 `memory` 对象中显式增加外发许可和服务配置。仅本机回环允许 HTTP，远端使用 HTTPS。认证值从宿主环境取出，匿名实例可省略 `apiKeyEnv`。

```json
{
  "allowExport": true,
  "hindsight": {
    "baseUrl": "http://127.0.0.1:8888",
    "apiKeyEnv": "HINDSIGHT_API_KEY",
    "timeoutMs": 5000
  }
}
```

内置适配器使用 Hindsight 的异步写入、操作状态和召回接口。按项目摘要隔离 bank，按开发分区、工作流和角色加标签。仅发送允许外发的主题、事实投影、运行与报告标识、文档 ID 和检索所需的范围。查询用工作流、角色和主题构造。真实服务的模型费用及保留策略由部署方管理。

- 本地事实提交后，独占领取写入才发送一次。服务受理后记录操作 ID。新运行每个角色最多核对 10 个待完成操作。优先核对最近的 5 个，余下按运行 ID 的散列值从较早的序号中轮换选取。宿主使用索引分批读取，积压操作无需一次全部载入内存。这不保证每个操作在固定时限内完成。单次 HTTP 请求默认超时 5 秒。核对并发执行，在召回之前，两个阶段合计可能等到约两次超时。
- `project.retention(id)` 可区分本地记录、排队、发送中、已受理、完成和结果不明。发送中断或结果不明须由宿主对账，禁止自动重发。读取失败时使用本地事实。未授权时不外发，也不自动补传以前仅存本地的记录。
- 普通语义命中只对本地原件排序。归纳通过 `source_fact_ids` 映射到文档，全部来源都必须属于本次允许的有效记录且已确认写入。来源缺失、越界或被撤回时丢弃对应建议。Hindsight 的不确定性默认标为 `unknown`。
- 嵌入方可在明确允许外发后用 `MemoryHost.open(policy, provider)` 对接自定义提供方。`MemoryProvider` 实现 `retain` 和 `recall`，写入成功返回即表示已确认。`AsyncMemoryProvider` 实现 `submit`、`check` 和 `recall`，先返回操作 ID，随后核对 `submitted`、`completed` 或 `unknown`。自定义提供方须设置调用超时，标识中不得包含秘密。更换后端或检索策略时更换稳定的 `provider.id`。
- 受理、写入完成、归纳完成和被召回是四个不同的状态。用具体任务名作为主题，例如 `[counting, histogram]`。泛化标签可能只匹配到原始事实。监控时分别检查 `retention`、`status.memory`、目录中的归纳及实际 Recall 回执。

### 处理未决外发

受信宿主先停止原发送者，通过 `project.inspect(id)` 核对文档与原提供方，再独立核实远端结果。仅在持有可追溯凭证后调用 `project.reconcile(id, { providerId, state, evidenceDigest })`。`evidenceDigest` 是宿主保管的对账凭证的 SHA-256 摘要，凭证须绑定目标与文档。框架不代查远端，也不向 Agent 开放此操作。

- 仅处理原提供方下仍有效的 `pending`、`submitted` 或 `unknown` 记录。确认写入后标记 `completed`，确认未写入并决定只保留本地时标记 `local`。仍无法确定时维持原状态。
- 对账记录与状态在同一事务提交。相同决定可重复提交，冲突决定会被拒绝。对账不会重新发送内容、修改已冻结目录或使撤回的来源重新生效。

## 单机运行与恢复

项目库启用 WAL 和同步提交，在已识别的当前库上维护检索索引。本地目录按纠正、输入及主题匹配分层读取，装满即停。语义命中按返回的文档 ID 核对来源。部分匹配、条目过长、稀疏主题和完整开发导出仍可能扫描大量历史。按项目监测库大小、冻结耗时、待确认写入和回退次数。详见[运行验证](../../benchmarks/memory-hindsight/README.md#运行验证)。

备份使用 SQLite 在线备份接口或停写后的一致副本。保留对应运行目录的清单、图检查点、回执和 CAS。恢复前停止相关写入，核对备份之后的撤回与未决外发。只恢复一份过期库可能重新暴露已撤回内容。项目库不会自动删除历史记录、已有快照或远端副本。回滚时让新运行使用已获授权的旧配置，原运行保留原绑定。需要立即停用某份旧快照时，终止受影响的运行。

## 稳定资产和实验

Memory 不修改 Skill、系统提示词、工作流或执行策略。RSI 可引用开发证据，稳定资产仍需独立评测、通过 EvalGate 和显式发布。受控对照在分叉前固定一次快照，以只读 `MemoryRun` 供两侧复用。计划的 `memoryDigest` 填写 `manifest.snapshots.generate`。不同摘要、未计划的记忆或可写分支会被拒绝。留出评测不得连接开发写入器。详见[对照契约](workflow-host.md#编译器-prompt-对照)。

[项目 RSI](workflow-rsi.md) 从开发反馈提名并验收候选资产。[历史实验](../../benchmarks/memory-hindsight/README.md#稳定资产验收)展示了开发测量全部通过、两份资产仍被拒绝的案例。
