# 跨运行反馈与按需 Recall

[跨运行数据流图](../architecture/scenarios.md#经验积累) · [系统架构](../architecture/overview.md)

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
3. 冻结时记录开发任务和入口摘要。注册图同时登记所有绑定的 `shell-evaluator` 的 EvalSpec 摘要，运行取消或没有反馈时仍禁止同一规格进入留出评测。每个角色的目录和全部可查内容写入本次 CAS。`adf.workflow-manifest/v1` 的可选 `memory` 保存 `adf.memory-run/v1` 身份与各角色快照摘要。回执库沿用现有格式固定清单摘要。`status.memory` 显示项目内运行 ID、角色摘要、条数和检索方式。审批人可核对静态资产及动态目录和详情，修改清单、快照或信封会使审批失效。
4. Codex 启动时只收到动态目录，例如 `M1 fact [来源前缀] ...`。有可查条目时，本次受管进程获得独立回环 MCP 服务 `memory` 的只读工具 `recall({"id":"M1"})`。工具只接受目录 ID，不接收自由查询、文件名或服务地址。详情文件不放进 Agent 工作区。服务随进程关闭，`memory-recall.jsonl` 在运行目录记录尝试、信封、快照、来源、返回摘要和字节数，不记录临时 URL 或凭据。
5. 每条已验证开发反馈先写入项目目录的 `memory.sqlite`。同一事件重放复用原记录，内容冲突被拒绝。后续迭代、审批和恢复只读既有快照。新运行可读取新反馈，无需等待原运行结束。状态查询、审批重放和 Recall 均不执行远端检索。

`compiler-opt` 在核验候选来源、评测报告、目标和回执一致后记录通过或失败、目标分数、候选与 EvalSpec 摘要和报告来源。`bug-triage` 在[验证器明确返回通过或拒绝](workflow-host.md#修复验证的退出码)后向已启用的角色分别记录修复结果。其 `reportDigest` 标识由验证尝试、信封、候选、诊断及结果构成的规范化回执投影。修复通过不证明诊断中的所有文字正确。基础设施错误、审批拒绝、未知结果和留出数据不进入自动反馈。默认只记录目标指标。跨运行查阅原件需要独立授权。

## 按需查阅归档原件

工作流选择有用的输出端口，宿主按流程和接收角色批准。以下配置允许修复助手查阅复现步骤和回归样例。诊断助手仍按自己的声明读取。请同步更新受信节点摘要。

```yaml
# 工作流的 fix 节点
memory:
  topics: [parser]
  sources: [reproduction, regression]
```

```json
{
  "memory": {
    "project": "parser",
    "directory": "/absolute/path/to/private/project-memory",
    "topics": ["parser"],
    "sources": [
      { "workflow": "bug-triage", "role": "fix", "ports": ["reproduction", "regression"] }
    ]
  }
}
```

| 工作流 | 可选端口 | 授权前需要检查的内容 |
| --- | --- | --- |
| `compiler-opt.generate` | `candidate`、`strategy`、`report` | 候选可能含源码。方案说明需要 `strategy: true`。完整报告可能含未单独授权给 Hindsight 的指标 |
| `bug-triage.diagnose`、`bug-triage.fix` | `reproduction`、`diagnosis`、`candidate`、`strategy`、`regression` | 诊断是助手的判断。回归样例需由验证器[显式输出](workflow-host.md#修复验证的退出码) |

嵌入式工作流使用 `withMemory(node, { topics, sources })`。受信代码完成验证后可以给 `MemoryRun.observe(role, feedback, selection)` 增加一组选定的引用。内置工作流已完成此映射。自定义工作流使用 [ArchiveSelection](../../packages/runtime/src/host/feedback/materials.ts)，其中 `candidate` 是被验证的产物引用，`verification` 指定已提交的尝试及其信封，`sources` 将输出端口映射到生产尝试。宿主核查验证输入、候选及其直接父产物、同一次生产的其他输出和验证器输出。接口不接受文件路径。

注册工作流按接收角色冻结的端口选择原件。候选端口始终绑定候选生产尝试，其他已选端口若对应多个尝试则拒绝整批反馈。直接父产物须匹配 ID、版本和摘要。重放时核对原始清单凭据与已存原件，保留旧事件的单候选归档。工作流可用 `previousFact` 提供旧版事实原文，仅在原文和其他字段完整匹配已提交事件时复用该事件。

- 每个角色可声明 1–8 个端口。两侧一致授权的 UTF-8 原件按内容摘要复核，单份最多 16 KiB。空白、二进制或超限内容不复制。只保存授权副本，事实的文档 ID、外发正文和 RSI 开发导出均不增加原件。相同的方案说明如果另行授权了 `context.includeStrategy`，仍遵循该字段的外发规则。
- 目录先保留事实和建议，再给已选入的单来源事实添加原件编号。每个快照的原件响应合计最多 256 KiB。目录或单次可读字节不足时跳过原件。首次启动只注入一行摘要及可用编号。可直接 `recall({"id":"M1.R1"})`，无需先读 `M1`。这两次读取各自消耗同一个会话的次数及 UTF-8 字节预算。工具返回的是历史数据，当前权限和验收规则不变。
- 本机归档、交给后续 Agent、向 Hindsight 外发是三个独立范围。授权跨运行查阅可能把原件发送给接收方模型。仅选择已经排除凭据、隐私和留出信息的端口。可选的[可见会话](run-archive.md)只用于本机复盘。
- 查阅记录区分条目与原件，并在能核对到生产尝试时标出查阅轮次。给定验证尝试时只按该尝试与报告定位。旧记录没有尝试号时，仅唯一报告可关联。修复验证即使没有文件报告也可定位。只有确认交付时才标记最终成果。

### 在启动目录里展示失败反例

验证器负责寻找小而可复现的输入，并记录期望值和实际值。ADF 不解释输入结构。验证失败时，编译验证器可把 `summary` 写成单行 `Counterexample: x=1 expected=2 observed=1`。修复验证器可把同一格式写在 `regression` 的第一行。其余内容留在原件。格式标记不改变通过条件、退出码或后续路由。编译错误、超时及未复现的差异只记录原因。

“最小”由工作流定义。[标识符验证器](../../examples/autonomous-runs/repair.py)按长度枚举，[矩阵等原生内核的验证器](../../examples/native-compiler/verify.py)按输入面积排序。对大输入，先限定合法变体和探测预算，再用同一份候选和参考实现单独复查。最小性只覆盖实际检查的集合。复查不参与打分。[两类任务对照](../../benchmarks/memory-hindsight/counterexample.md)记录了扩大探测范围后得到更短反例的情况。

工作流照常声明 `memory.sources`。宿主在对应的原件授权中显式开启短反例，例如仅对修复角色启用下列配置。

```json
{ "workflow": "bug-triage", "role": "fix", "ports": ["regression"], "includeCounterexample": true }
```

- 仅接受开发反馈中由该次验证尝试产生的已授权原件。内置工作流仅在确认拒绝后指定 `report` 或 `regression`。一次验证输出多份 `eval-report` 时，仅允许预览本条反馈所绑定的报告。自定义工作流在同一条件下设置 `ArchiveSelection.failurePort`，可以直接输出带上述标记的纯文本首行，无需构造编译评测报告。未授权时仍按原规则归档，历史数据不补写。
- 标记后的示例限单行、非空、无控制字符、最多 256 个 UTF-8 字节。先装入原有条目和原件编号，再用剩余目录额度附加完整反例。相同反例只在首个对应编号旁展示一次，各份原件仍可单独查阅。超限、原件不可查或权限收紧时不展示。内容按 JSON 字符串引用，视为数据。验证器应只选可共享的输入和值，避免抄录候选日志、秘密或留出样例。
- 反例随原件保留在本机，只有写入和读取时都开启才可能进入下一次启动目录。它会直接提供给获准的接收模型。查看启动目录不计作 Recall。原件响应、向 Hindsight 外发的事实投影和 RSI 开发导出保持不变。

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

### 可选的方案说明与场景参数

同样的静态特征可能对应不同分块或不同访存顺序。只有宿主明确授权，`compiler-opt.generate` 才会随验证结果共享这些区别。将以下配置加入宿主的 `memory`，两个字段可以单独开启。

```json
{
  "context": {
    "includeStrategy": true,
    "metrics": ["rows", "width", "columns"]
  }
}
```

| 数据 | 谁提供 | 后续任务能看到什么 |
|---|---|---|
| 验证结果 | 已固定的评测器 | 目录含简短结果。查阅详情可读到通过与否、已有的目标分数、获授权的特征和来源标识 |
| `context.metrics` | 评测报告中的指定数值 | 场景参数进入目录摘要和详情。为便于同条件比较，应选稳定的尺寸、线程数等，避免选择耗时等随试验变化的结果 |
| `context.proposal` | 提交当前候选的助手 | 仅随详情返回。它是与候选一并提交的公开方案说明，未由评测器认证。不会作为特征标记或策略采纳证明 |
| 模型建议 | Hindsight 或自定义提供方 | 多来源建议有独立摘要，单来源建议随相应条目提供。查阅可读到建议正文、来源摘要和不确定性 |

- `metrics` 可列 1–8 个互异的字段名，格式为 `[A-Za-z][A-Za-z0-9_-]{0,39}`。只投影本轮报告中存在的有限数值。`includeStrategy: true` 还要求生成节点声明 `strategy` 输出。宿主核对同轮已提交的候选、生成回执和方案说明的产物关系，只读取受支持的助手输出。空白、缺失、含 NUL 或超过 1024 个 UTF-8 字节的说明自动略过，不影响评测结论。
- 这些字段与已核对的事实分开保存在 `FeedbackDocument.context`。启用外发会同时发送获授权的场景参数和说明，后者标注为待验证的自述。说明可能包含助手复述的输入，请在授权前审查工作流，勿在其中放入敏感信息。嵌入方主动提交时须校验内容与回执，并提供 `attemptId` 和评测规格摘要。收窄授权后，新增检索和开发导出排除含未授权字段的整条记录及依赖它的建议。已有快照、人工纠正和历史数据不会被自动补写。
- 每条目录摘要最多 100 个 Unicode 字符。后续运行只能读取本次选入的资料。工作台可从原任务补充显示当时的方案说明、完整报告和源码链接。助手能否直接查阅这些内容取决于本次冻结的原件目录。

### Hindsight 如何形成建议

内置适配器为有策略特征或场景补充的记录设置工作负载标签，默认使用 `observation_scopes: combined`。标签绑定主题集合、输入摘要、评测规格摘要和已提供的场景参数。开启补充字段却缺少输入摘要时，按报告隔开。不同输入仍可互相检索，每条建议的所有来源都要通过本地核对。

宿主可在已允许外发的 `memory.hindsight` 下添加 `"compareInputs": true`。它需要显式列出 `memory.context.metrics`。只向已经允许的 Hindsight 库写一次开发事实。

- 有输入摘要、评测规格和获准数值场景的开发记录保留原有单输入分组，同时加入一个跨输入分组。后者固定项目、开发分区、流程、角色、完整主题集合、评测规格和实际场景字段名集合，允许输入摘要和字段值不同。使用 Hindsight 的两组显式 [observation scopes](https://hindsight.ai/oss/developer/configuration)，可能增加归纳调用和等待时间。缺少条件的记录沿用默认分组，旧库不回填。
- 召回时，宿主从每份已确认的有效来源重新计算分组。跨输入建议至少要覆盖两种不同的输入或场景，且完整主题须与本次请求一致。只打开一个输入的明细时仍可获取此输入自己的建议。关闭该选项后，新目录不使用带跨输入标签的归纳。现有运行继续使用原快照。
- 多输入建议的启动摘要标为 `suggestion across inputs`。详情按来源附带评测摘要和获准的数值场景。助手可再查阅入选的原始结果。归纳只提供假设，不能依据两个不同输入的整案分数推出阈值或单一策略的因果收益。受控配对实验需由工作流定义，分组时使用自己的评测规格。
- 后续普通开发任务继续自动写入，Hindsight 异步更新归纳。只有通过来源核对且入选后续目录的建议才可见。新证据不保证自动改正每句话。撤回、纠正、只读留出运行和 RSI 发布规则不变。

[原生编译样例](../../examples/native-compiler/configure.py) 为新建的库启用跨输入归纳，要求写明适用场景、优先尝试、需要谨慎和下一步验证。只有一份样本时要明说缺少对照。实测落后、正确性失败和测量波动要分开表述。旧库保持原来的归纳任务和记录。已有工作区应使用新配置单独登记，避免改变运行中的授权或回填历史。见[跨任务对照](../../benchmarks/memory-hindsight/README.md#跨任务对照)。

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

工作台按当前项目和存储目录核对历史运行。若当前角色已收窄 `memory.sources`，包含未授权端口的旧目录不再对工作台开放。查阅、列出目录和拒绝等统计均核对调用尝试与角色绑定。

用 `adf web --registry profiles.json --data-dir workspace --allow-memory` 开启「经验与改进」。默认关闭。页面只读取已授权的本机数据，不向 Hindsight 发查询、补传资料或核对写入回执。

- **经验库**按工作流和角色切换。模型归纳来自同一配置、流程和角色最近更新的至多 8 次运行。按正文、不确定性和来源集合去重。只显示所有来源都能在当前项目、流程、角色和完整主题下核实、仍有效且已确认写入的归纳。它们是助手曾经可以查阅的内容，不能代表远端全部知识。关联来源只能证明相应的评测事实，归纳的其他断言仍需验证。工作台先展示可核验的多来源跨输入建议，其次是其他多来源建议。没有多来源建议时展示全部建议。模型的语言和段落标题只影响排版，不参与排序。已有证据被另一条跨输入建议完整覆盖且后者有更多来源时，前者收在其他历史建议中。该排序只帮助阅读，不代表较短的建议已失效。其他格式仍可查看原文。
- **历史方案与实测结果、人工纠正**按本机项目、流程、角色和完整主题集合查询有效开发反馈，合计每页 25 条。保留成功和失败的评测以供查阅、归纳与 RSI 核对。评测成绩适用于整体方案，评测器识别的特征和助手提交的方案说明分别展示。验证尝试与报告摘要匹配时链接到对应轮次。历史记录缺少尝试号时要求报告在同次运行内唯一。无法核对时只链接到已知运行。开发视图补充主题和记录指纹。
- 标题旁的问号支持悬停、键盘聚焦和点按，点击可固定，Esc 可关闭。「查看共享内容」列出该条的共享字段及当前角色获准的原件名称。原件副本损坏时单独提示，后续选取仍可使用完整的事实，既有快照不变。缺少来源任务时，当前页能按文档标识核对的建议来源可直接展开相应记录。
- **保存情况**区分本机保存与外部写入状态。`submitted` 表示服务已受理，无需人工审批。后续相关任务启动时宿主分批检查，本机记录可能滞后。`unknown` 需要维护者核对，宿主不会自动重发。
- **经验使用 → 查看内容**还原单次运行启动时固定的目录，按角色查看每条的启动摘要、详情正文和查阅次数。已查条目按首条有效查阅回执的顺序展示，未打开条目单列。启动目录可能包含后来撤回的记录。查阅计数来自可核对的详情读取事件，不代表采纳或收益。打开多来源归纳不会给每个来源增加查阅次数。记录不全时只展示可核对的部分。
- 另行授权 RSI 后，可在「对照验证」查看提案、验收条件和开发依据，在「版本发布」查看发布状态。经验更新不会直接发布版本。
- 在同一命令上追加 `--allow-feedback` 才允许纠正和撤回。浏览器只提交范围标识、已有记录、动作和文本。宿主重读本机注册并核对精确作用域。纠正保留原文，另记一条人工反馈，继承任务与主题，不继承成绩或实现标签。再次纠正时，工作台显示上一条纠正摘要，并沿替代关系定位原始实测轮次。重复提交同一纠正使用同一事实摘要。撤回必须说明原因。已有任务和已发布资产保持不变。
- 已配置 Hindsight 外发的项目会按策略同步纠正。撤回只切断后续本地引用，不删除远端记录。请勿把秘密或留出内容填入纠正。
- 嵌入方使用 `MemoryHost.view(policy)` 打开已有项目，使用 `records(selection, offset, limit, runId?)` 查询当前页并在用完后关闭。每页最多 100 条，按新到旧排序。选择范围显式声明了已授权的 `sources` 时，`materialPorts` 列出可共享的原件端口。无可用原件时省略该字段，副本损坏时为 `null`。只读连接不初始化项目、不建表、不访问提供方。运行快照要先核实清单，再用 `readMemoryCatalog(blobs, role, digest, archive)` 读取。用 `readMemoryActivity(directory, manifest, origin, { blobs, archive })` 获取相同核验口径的计数。`origin` 可以是 `selected` 或 `inherited`。省略归档参数的旧调用无法核对实际执行身份。缺失、截断或异常日志不会参与评测或恢复。

## 排查记忆是否生效

先查看 `adf status` 或 Inspector。两个视图都从运行目录读取，无需连接项目库或 Hindsight。

| 要确认的事项 | 宿主状态中的依据 |
|---|---|
| 本轮提供了什么 | `memory.roles[role]` 固定快照摘要、`retrieval`、目录条数、建议数和纠正数。检索方式为本地、查询提供方或失败回退 |
| 是否沿用历史目录 | 状态分支的 `memoryActivity.roles[role].inherited` 为真。沿用原快照时不产生新的筛选统计，只计算分支自己的读取与反馈。产物分支重新检索 |
| 哪些结果没被采用 | `memoryActivity.roles[role].selection` 汇总提供方返回、不合法、未核实来源、参与排序、重复和超预算次数。一次候选可能尝试不同长度，不能把计数相加当作总条数 |
| Agent 是否真的读了详情 | `sessions`、`listed`、`queried` 按执行尝试去重。`reads` 和 `bytes` 统计成功返回次数和 UTF-8 字节。`refused` 细分未知条目、调用额度和字节额度。列表可见、读到详情、落实策略分别需要不同证据 |
| 本轮留下了什么 | `feedback` 按文档去重，`uncertain` 是写入时外发尚未确认的数量。项目当前状态另查 `project.retentionCounts()`，仅统计有效记录 |

宿主将筛选和反馈元数据尽力追加到私有的 `memory-events.jsonl`。工具访问先写入必需的 `memory-recall.jsonl` 审计，再返回详情。汇总每个文件最多读 2 MiB。旧运行缺筛选记录、文件过大或损坏时 `partial` 提示数据可能不全。缺少可选日志不会阻塞执行，计数为零也不能排除丢失的事件。审批和恢复仅依赖原有清单、回执、检查点与 CAS。

嵌入方可用 `MemoryHost.open(policy, provider, observer)` 接收 `selection`、`feedback`、`confirmed`、`retracted`。观察者异常不改变已提交结果。使用 `recordMemoryActivity(runDir)` 和 `readMemoryActivity(runDir, manifest)` 可复用相同的运行视图。通过 `project.inherit` 创建运行时，读取活动记录的第三个参数传 `'inherited'`。日志损坏仍会标记 `partial`。会话审计仍由 `memory.session(role, audit)` 独立处理。可选[追踪](../engineering/tracing.md)只输出阶段、计数、耗时和有限状态。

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

内置适配器使用 Hindsight 的异步写入、操作状态和召回接口。按项目摘要隔离 bank，按开发分区、工作流和角色加标签。仅发送允许外发的主题、事实投影、运行与报告标识、文档 ID 和检索所需的范围。查询用工作流、角色和主题构造。可以用宿主的 `memory.hindsight.recallHint` 追加库中常用的检索词，例如 `【适用场景】 【优先尝试】`。它是最多 160 个 UTF-16 代码单元的非空单行静态文本，不得含 NUL，也不应填写秘密或任务内容。提示不改变主题和来源的授权范围。真实服务的模型费用及保留策略由部署方管理。

- 本地事实提交后，独占领取写入才发送一次。服务受理后记录操作 ID。新运行每个角色最多核对 10 个待完成操作。优先核对最近的 5 个，余下按运行 ID 的散列值从较早的序号中轮换选取。宿主使用索引分批读取，积压操作无需一次全部载入内存。这不保证每个操作在固定时限内完成。单次 HTTP 请求默认超时 5 秒。核对并发执行，在召回之前，两个阶段合计可能等到约两次超时。
- `project.retention(id)` 可区分本地记录、排队、发送中、已受理、完成和结果不明。发送中断或结果不明须由宿主对账，禁止自动重发。读取失败时使用本地事实。未授权时不外发，也不自动补传以前仅存本地的记录。
- 普通语义命中只对本地原件排序。归纳通过 `source_fact_ids` 映射到文档，全部来源都必须属于本次允许的有效记录且已确认写入。来源缺失、越界、被撤回，或服务报告的 `proof_count` 与不同来源事实 ID 数不符时丢弃对应建议。Hindsight 的不确定性默认标为 `unknown`。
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
