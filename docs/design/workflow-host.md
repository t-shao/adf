# ADF 本机运行指南

[外部工作流指南](../guides/external-workflows.md) · [调试判断流程图](../architecture/scenarios.md#工作流调试) · [架构与扩展](../architecture/overview.md) · [历史版本复现](../engineering/legacy-archive.md)

## Workflow Host CLI

第一次使用可从[本机审批示例](quickstart.md)或[外部工作流指南](../guides/external-workflows.md)开始。默认 `adf`（`node packages/cli/dist/bin.js`）不包含内置业务工作流，运行任何流程都需要使用[所有者登记了图的启动程序](#登记本机适配器)（例如 `node examples/bug-triage/host.mjs`、`node examples/compiler-opt/host.mjs` 或 `node examples/registered-workflow/host.mjs`）。[工单脚本](../../examples/ticket-import/README.md)使用独立的 `--resume` 参数。

若本机无法提供标准隔离，只运行受信的只读 Codex 任务时，可以按[本机一次授权](../engineering/unisolated-deployment.md#本机-codex-一次授权)准备私有策略。首次执行 `adf authorize --policy FILE`，同一宿主、账户、策略和登录文件版本可在有效期内复用。每次 Agent 执行仍需审批。用 `adf authorize --policy FILE --revoke` 撤销后续派发。

先准备模板与独立的宿主策略。下例假设使用 Shell 节点，`state` 路径尚不存在。宿主会在已有父目录下创建仅当前用户可访问的运行目录。

```sh
adf run --config template.yaml --data-dir state --policy owner-policy.json
adf status --data-dir state --policy owner-policy.json
```

| 看到的状态 | 下一步 |
|---|---|
| `waiting_approval` | 核对诊断或 Agent 执行内容，取当前 `approval.id`。用 `adf decide --data-dir state --policy owner-policy.json --approval ID --outcome approve` 批准，或将结果改成 `reject`。并行请求全部答复后推进图 |
| `pending` | 先确认原执行进程是否仍在工作。原宿主退出后，用 `adf resume --data-dir state --policy owner-policy.json` 继续。尚未作出的审批仍需人工决定 |
| `cancel_requested` / `cancel_needs_recovery` | 已禁止推进。按[取消步骤](#查看和取消)再次核实停写 |
| 工作流终态或 `cancelled` | 检查[终态含义](../architecture/implementation.md#官方工作流样例)和产物。新任务使用新目录 |

只有 `run` 接受 `--config` 与可选的 `--run-id`（默认 `workflow-run`，1 至 80 个英文字母、数字、下划线或连字符）。后续操作读取清单，不再解析原 YAML。保留原策略文件内容，哪怕只改空白也会改变摘要。更换 Runner 绑定或使用过期的审批 ID 会被拒绝。

### 模板和策略如何对应

| 配置 | 约束 |
|---|---|
| 公共字段 | `template`、`revision`、`input`、`budget.maxIterations` 必填。输入在 `{text: ...}` 与 `{path: ...}` 中二选一，相对路径以配置文件所在目录为准。轮数为 1 至 64。可省略 `runMode` 或填 `debug`。所有业务可变配置均放在 `parameters` 对象中，由已登记工作流的 `bind(parameters, assets)` 校验 |
| [bug-triage 样例](../../examples/bug-triage/README.md) | 独立注册样例：`parameters` 内配置 `reproduce`、`verify` 命令与 `diagnose`、`fix` Runner；诊断后经 `approval.artifact` 进行独立人工审核 |
| [compiler-opt 样例](../../examples/compiler-opt/README.md) | 独立注册样例：`parameters` 内配置 `generator`、`evalSpec` 与可选 `routerThreshold`；动态计算目标并固定验证器、测试集、参考输出与工具链 |
| [宿主策略](../../packages/runtime/src/policy.ts) | 默认 `standard`。单次 CLI 和外部注册图另支持 [unisolated 开发部署](../engineering/unisolated-deployment.md)，须使用独立目录和限时同意。必填的 `trustedExecution` 按 Runner ID、版本和完整节点的 `nodeDigest` 匹配。可选的 `trustedEvaluators` 额外限制验证器内容摘要，空列表会拒绝所有评测器 |

普通命令使用 `executable`、`args` 和可选的 `timeoutMs`。在选择 Runner 的字段内，Shell 使用 `runner: shell-exec` 和嵌套的 `command`。Agent 使用 `runner: codex` 或 `runner: agy`、`prompt` 与匹配授权的 `executable`，见[节点构造器](../../packages/cli/src/templates/workflow.ts)。普通 Shell 不提供 Agent 或 Candidate 的沙箱边界，不能用于直接执行不受信的候选。不允许通过模板注入任意图代码。

**升级后使用全新目录。** 本版清单为 `workflow-manifest.json`（`adf.workflow-manifest/v1`）。回执库通过 SQLite 的 `application_id`（ADFR）和 `user_version`（1）标识格式。旧运行、stdio 服务及实验数据均不自动转换。使用新目录前先核实旧任务及其外部副作用，幂等键不跨目录去重。

### 嵌入原生 LangGraph

受信的 TypeScript 进程可从 `@adf/runtime/host` 引入 `advanceGraph`。传入原生编译图及其持久化 checkpointer，保持 `runId`、`manifestDigest`、`receipts` 和 `recursionLimit` 不变。使用方式见[独立图的审批与恢复测试](../../packages/runtime/tests/graph-session.test.ts)。

```ts
const graph = workflow.compile({ checkpointer })
const session = { runId, manifestDigest, receipts, recursionLimit: 32 }
const state = await advanceGraph(graph, session, { action: 'run' }, () => input)
```

- `status` 只读。首次 `run` 或在首个检查点前中断的 `resume` 才调用输入工厂。工厂需能重复读取同一份已固定输入。
- 每个 `interrupt` 请求是带独立 ID、不含 `decision` 字段的 JSON 对象。`decide` 接受当前 `approval` 和 `approve` 或 `reject`。同一节点可依次请求多次。并行中断逐个确认，收齐答复后由 LangGraph 按 ID 恢复，图得到原请求与决定。恢复时，宿主按任务、提问顺序和中断 ID 核对答复，分别读取父图和子图的原生检查点。相同的提问文字不会共用审批。冲突或未知写入停止推进。
- 决定已提交或节点已写入结果，但最终检查点尚未提交时，用 `resume` 恢复。宿主交由 LangGraph 合并待提交的写入，状态读取不会推进图。
- 调用方负责授权、运行写锁、清单绑定、预算和受信执行端。外部操作必须使用按操作键核验回执的 Worker。裸图的状态和 `history()` 只供受信进程读取。客户端不能上传可执行图。

### 登记本机适配器

要在 CLI、Python 和工作台运行自己的 LangGraph 图，使用独立的 JS/TS 入口登记 [RegisteredWorkflow](../../packages/cli/src/workflows/registration.ts)。端到端教程见[外部工作流指南](../guides/external-workflows.md)，最小示例见[文本导出示例](../../examples/registered-workflow/README.md)。默认 `adf` CLI 不内置业务工作流，历史内置工作流目录会明确拒绝重开而不会自动转换。

```ts
import { executeCli } from "@adf/cli"
import { workflow } from "./my-workflow.js"

process.exitCode = await executeCli(process.argv.slice(2), { workflows: [workflow] })
```

已有的工作台宿主也可调用 `serveWorkbench(args, { workflows, histories, previews })`。`workflows` 提供可运行图和预览，`histories` 提供独立的只读快照，`previews` 只提供图。可运行图与同名历史记录共存。不要给同一 ID 重复注册预览。旧快照不会因此取得审批、恢复、产物读取或重跑权限。

**接入和恢复**

- 登记代码在宿主进程内执行，拥有该进程的权限。只加载所有者审查过的模块。配置、RPC 和网页均不接收可执行模块路径。每个宿主实例只允许一个同名版本。
- 在 YAML 中用 `template` 和 `revision` 选择已登记的实现。清单保存版本、参数和准入后的节点，按摘要绑定运行。重启时使用同一入口。缺少登记或版本不一致会拒绝恢复。`revision` 是所有者的版本承诺，建议用不可变构建摘要，保留能打开旧运行的版本。框架不会自动检测同名同版本的代码改动。
- `bind(parameters, assets)` 校验参数并返回角色到执行节点的映射。列举预设时，本地文件只分配不透明引用。不要用其内容或摘要决定执行器与授权。无外部任务时可以省略。所有者通过 `initial` 传入已固定的源文件引用、轮数预算与参数。图自行实现业务停止条件。可选状态字段 `iteration` 表示已用轮数，必须是预算范围内的非负整数。
- `graph(operations)` 返回原生 `StateGraph`。预览和执行使用同一工厂，宿主在运行时注入持久化检查点。图构造、`bind`、读取和投影均应无外部副作用。分支、并行与循环仍由 LangGraph 调度。`nodeLabels`、`publicRoutes` 和 [stepMetadata](../../packages/runtime/src/host/index.ts) 仅描述公开名称、分支和节点的输入输出。
- 节点用 `operations.execute({ role, key, inputs })` 调用已绑定执行器。每个逻辑操作使用稳定的独立键。并行分支共享本次运行的本机执行槽，轮到某个调用时重新核对其授权。跨运行的设备配额仍由执行端管理。`resources()` 提供运行归档与产物读写。复用现有授权、Agent 审批、隔离和取消规则。按需捕获 `@adf/runtime/host` 的 `ExecutionDeclined`，在图中明确拒绝分支。
- 使用 `shell-evaluator` 时，在 `bind` 中通过 `assets` 固定 EvalSpec 及其引用文件。宿主将实际的验证解释器纳入程序指纹，包括未指定路径时选用的 Python。更换解释器后须重新核对授权。
- `operations.confirm({ title, detail })` 以布尔值返回人工选择。已有原生 `interrupt` 的图可以通过 `review` 投影公开标题和正文。重复进入节点时保持提问顺序，副作用必须可按键重放。

**结果和证据**

- `complete(values, evidence)` 在终态和每次重新读取时核验业务证据。无文件的正常完成返回 `completed`。其余未交付终态可选 `rejected`、`aborted`、`no_valid_candidate`。`verified` 要求至少一个输出，用 `{ role, key, port }` 指向已成功提交的执行回执。宿主核对角色、节点、端口和文件摘要。`outputs[0]` 是主交付物。
- 引用入口的 `evidence.source` 标识固定的引用描述符，`evidence.sourceContentDigest` 给出清单固定的文件摘要。`compiler-opt` 核对 `prepare` 消费的入口和复制后的基线，普通入口直接使用 `source.digest`。
- `objective` 声明指标、方向和可选目标，也可以用 `objective(parameters)` 在构建时计算一次，返回 `undefined` 表示无目标。宿主校验并将静态结果固定到清单中。`verified` 可提交 `metrics`，键为 1～64 个英文字母、数字、点、下划线或连字符，以英文字母开头，值为有限数。目标指标可由 `score` 或 `metrics` 提供，两者同时提供时必须相等。宿主合并指标并按目标方向计算 `targetMet`。`trend(values)` 只返回允许公开的轮次和指标。`ratioMetric` 可随已验证结果提供逐样本正数读数，样本 ID 和原始配对表留在宿主。样本、单位或方向不匹配时仅并列展示。
- 默认按输入、工作流版本、参数、绑定节点与执行程序指纹判断可比性。若只有生成策略在变，`evaluation(parameters, nodes)` 可明确列出评测角色和其余固定条件。遗漏评测条件会令结果失去可比性。重跑从新运行开始。需要开启 `task.evidence` 与 `task.explore: ["artifact"]` 时，工作流通过可选 `evidence(values, evidence)` 返回受宿主核验的操作键与端口引用。

### 外部图的开发反馈

登记原生图后，在生成节点声明 `memory: { topics: ['stock'] }`，并在项目中授权主题。宿主在 `operations.execute` 内绑定该角色冻结的 `adfMemory`，检查生成物的父引用。图不传递 Memory 路径或自行拼装快照。新运行按项目、工作流、角色和评测契约选取经验。契约包含图版本、评测节点和工具、目标与 `evaluation().conditions`。所有者须列全评测角色和非节点条件，变更评测语义时更新 revision。缺省只按图版本隔离，不能自动写回。

`complete` 可在 `verified`、`rejected`、`no_valid_candidate` 或 `completed` 中附上单条 `feedback` 或数组。每条按验证回执独立判定，整批校验并在同一事务中提交。单条反馈沿用终态一致性检查。数组可以同时记录早期拒绝和后续通过。`aborted` 不写入反馈。

```ts
const feedback = {
  candidate: { role: 'export', key: 'export/1', port: 'candidate' },
  verification: { role: 'check', key: 'check/1' },
  summary: '库存编码格式',
  fact: '将 SKU 作为字符串导出，保留前导零。'
}
```

宿主读取本次运行中两个不同角色的提交回执，校验候选、输入谱系和结论。普通检查命令用退出码 0、1 对应 pass、reject，默认从 `candidate` 端口消费候选。若输入名不同，在 `evaluation()` 中用 `candidateInputs: { check: 'artifact' }` 指定，随契约固定。调用 `RoundReader.commandEvaluation` 时给出相同的 `candidateInput`。标准评测器还须有与候选及绑定 EvalSpec 一致的唯一报告，以 `hardGatePassed` 判定结果。默认把反馈写给候选生产角色。指定上游 `recipient` 时须同时给出该角色的提交尝试 ID `recipientAttempt`。宿主沿已提交的输入和产物父引用核查直接或传递消费关系。上游记录用 `upstream` 关联下游结论，只有候选生产者可获得直接 `trial`。事实文本由受信适配器负责筛选，宿主只能核对事实的证据来源。重复恢复按评测尝试幂等，冲突报错，查看和只读留出运行均不写入。切换契约后旧快照可检查，旧的无契约目录不能继续写回。见 [CLI 合成集成测试](../../packages/cli/tests/registered-memory.test.ts)。

### 本机 stdio

宿主在本机登记配置和策略，客户端按名称选择。握手使用 `adf.rpc/v1`、客户端信息和可选帧大小上限，无需声明 IR 版本。使用 [Python stdio](../../clients/README.md) 前确认握手能力 `capabilities.workflow = adf.workflow/v1`，方法使用 `workflow.*`，提交或审批响应丢失时用原幂等键核对已提交结果。

```sh
adf serve-stdio --registry profiles.json --data-dir service
```

服务根目录保存 `stdio-receipts.sqlite` 和 profile 绑定。实际运行位于 `service/runs/<runId>`。启动时显式传入 `--allow-cancel` 才会声明 `capabilities.cancellation = adf.cancellation/v1` 并开放 `workflow.cancel`。Python 使用 `Client.local(..., allow_cancel=True)`。重复提交或审批仅在原记录已完成时复用响应，收到 `driver_busy` 时先对账，勿更换幂等键重发。

### 按任务绑定输入

构建后用 `python3 examples/autonomous-runs/run.py` 体验[两个本机进程](../../examples/autonomous-runs/run.py)。加 `--demo --open` 可以在专用工作区体验[完整的工作台示例](../../examples/autonomous-runs/README.md)。脚本新建工作区，两个输入按各自的轮次预算运行，独立解释器穷举 256 个值验证候选并统计指令数。脚本输出的 `web` 命令可以在进程结束后反复打开。这里的收益限于示例指令集，生成器是确定性规则，真实 Agent 仍需要宿主授权和系统隔离。

运行清单保持 `adf.workflow-manifest/v1`。所有者可在登记项添加 `task`，启用单独版本的任务绑定，旧预设、旧幂等键和单次运行目录保持原行为。下例中 `bytecode`、`source` 和元数据字段都是使用方自定的名称。

```json
{
  "bytecode": {
    "config": "opt.json",
    "policy": "policy.json",
    "task": {
      "inputs": {
        "source": {"kind": "text", "entry": true, "roles": ["evaluate"]}
      }
    }
  }
}
```

握手返回 `capabilities.tasks = adf.task/v1` 后，`workflow.submit` 和 `adf submit` 接受相同的请求对象。旧驱动遇到新字段必须明确拒绝。Python 的 `Client.local` 和 `run` 用法见[客户端示例](../../clients/README.md)。

```json
{
  "profile": "bytecode",
  "idempotencyKey": "u8.v2.power",
  "inputs": {"source": "x 0 + 2 4 * *"},
  "metadata": {"suite": "u8", "wave": "v2", "case_id": "power"},
  "budget": {"rounds": 2}
}
```

```sh
adf describe --registry registry.json --profile bytecode
adf submit --registry registry.json --data-dir state --request request.json
adf status --registry registry.json --data-dir state --run-id ID
adf decide --registry registry.json --data-dir state --run-id ID --approval ID --outcome approve --idempotency-key KEY
adf resume --registry registry.json --data-dir state --run-id ID
```

- 各输入端口必须全部提供，最多 32 个。`entry` 指定一个文件型起点，可覆盖模板默认输入。其余端口必须列出 `roles`。允许的消费角色由工作流声明，当前编译流程为 `generate`、`evaluate`，修复流程为 `reproduce`、`diagnose`、`fix`、`verify`。额外输入使用保留的 `task_名称` 端口，在该步骤的 `task/名称` 下可读。评测器相对于 `build` 目录读取，挂载位置取决于执行器类型，与角色名无关。业务字段只用于观察、分组和比较，不自动发给 Agent。
- `text` 收字符串，`json` 收规范化 JSON。其他类型须在登记中给出所有者控制的 `root`。文件与目录分别用 `file`、`directory`，请求传 `{"path":"相对路径","sha256":"可选的小写摘要"}`。目录按相对路径和文件内容摘要组成清单，跳过空目录，拒绝符号链接、硬链接、特殊文件和路径越界。输入总量上限 64 MiB 和 4096 个文件，内联数据还受 RPC 帧限制，元数据上限 16 KiB。
- 默认 `mode: snapshot`，内容进入运行 CAS。`git` 只接受登记的本地仓库与 `{"path":"src","commit":"完整提交号"}`，读取原始 Git 对象，拒绝分支、子模块和链接。文件和目录也可选择 `mode: reference`，清单只固定目录、相对路径和内容身份。每次使用时核对内容，在独立工作目录提供只读副本，原目录不交给进程。工作流自己产生的产物可能包含输入。未提供版本摘要的引用允许普通运行，`task.reproducible` 标为假，不能作为严格对照。指定版本仍须保持外部资源可用。
- 登记图可以把引用型入口绑定到任意已声明的文件端口，执行器按已授权的 `inputFiles` 路径提供副本。引用在 CAS 中只保存内容描述，直接读取 CAS 或使用内联文本输入时请选 `snapshot`。引用型入口缺少文件映射时会拒绝执行。
- `budget.rounds` 是正整数，至多为模板的 `maxIterations`。请求绑定覆盖输入描述、元数据、预算、配置、策略、角色与程序身份。已完成请求重放不重新解析可变输入，同键异参冲突。任务清单摘要由本次运行回执核对，执行和恢复必须经原登记入口。
- 任务的 `status.delivery` 区分运行中、已交付和失败，给出本次使用的轮数，交付时带产物摘要和可选指标。编译流程在预算结束后仍消费最佳合格候选；定义目标时单列 `targetMet`。全不合格以 `no_valid_candidate` 结束。修复流程仅在 `verified` 时交付。取消和人工中断可直接查看 `status` 与审批详情。

### 历史探索

在同一注册项中启用 `task.evidence: true` 和 `task.explore: ["artifact"]`（要求工作流实现受宿主核验的 `evidence()` 投影）。新请求使用 `adf.exploration/v1`，独立于旧协议的实验分叉能力。

```json
{"runId":"原运行完整标识","round":1,"mode":"artifact","budget":{"rounds":2},"idempotencyKey":"try-a-new-strategy"}
```

[Python 客户端](../../clients/README.md#explore-a-previous-round)、`workflow.fork` 与 `adf fork --registry FILE --data-dir DIR --request FILE` 使用同一契约。客户端只选本次运行内从 1 开始的轮次，不能传入检查点内容、脚本、评测结论或额外权限。可另传 `guidance: {"text":"…","role":"generate"}`，按新运行的建议范围投递一次，旧消息不会转发。新预算默认取来源运行预算，上限受当前预设约束。

| 起点 | 子运行继承与重建 |
|---|---|
| `artifact` | 取指定轮次经宿主核验的候选作为新运行的入口输入，保留原任务委托给各角色的额外输入，包括评测对照。以当前兼容配置重新绑定版本与 Memory。允许尝试改进失败候选，原验证结论不能用作新结果。 |
| 原地 `resume` | 保持原有运行和剩余预算。仅用于继续已开始的工作。 |

- 宿主按当前检查点祖先和已提交回执验证指定轮次。新运行只导入需要的不可变内容，不复制父运行数据库、在途操作、回执、审批或会话。每次派发重查当前授权。子运行的 `task.origin` 记录父运行、轮次、方式、来源验证结论、候选与检查点摘要。
- 幂等键和普通提交在同一工作区内去重。已完成的同键同请求返回原响应。不同来源、参数或预算冲突。若原请求已认领但尚未返回，先核实已有运行，禁止再派发。版本或依赖不兼容时终止创建。
- 用 `python3 examples/autonomous-runs/run.py --explore` 在新的私有工作区运行示例，从第一轮产物派生新分支。
- 在工作台启用 `--allow-explore` 时，宿主入口需传入对应的 `ExplorationSubmitter`（例如 [examples/compiler-opt/submitter.mjs](../../examples/compiler-opt/submitter.mjs)），以便新派发进程持有同一套已登记工作流。

### 从工作台创建分支

通过 `adf web --registry FILE --data-dir DIR --allow-explore` 开启「从这里探索」。普通启动和分支各自授权。需要补充思路时另开 `--allow-guidance`。本地提交器为每个请求创建一个独立进程，通过进程间通道发送请求。持久登记后返回 202 和新运行句柄。关闭工作台不停止新运行，可通过原运行下的「关联运行」跟进。

外部调度器可以在本机 TypeScript 入口替换提交器，传入工作台参数与回调。提交器应按 `idempotencyKey` 去重，并把原请求交给已授权的同一工作区执行 `workflow.fork`。外部排队返回 `queued`，工作台不为队列创建占位运行。只有本地已存在对应登记时才可返回 `started`。请求可能含人工建议，仅交给获得相应授权的提交器。

```ts
import { serveWorkbench, type ExplorationSubmitter } from "@adf/cli"

const submit: ExplorationSubmitter = async request => {
  await queue.enqueue(request.idempotencyKey, request)
  return "queued"
}
await serveWorkbench(["--registry", registry, "--data-dir", directory, "--allow-explore"], submit)
```

## 轮次证据

- 只有运行启动时和工作台当前注册的预设均声明 `task.evidence: true` 时，`workflow.rounds({runId})` 和工作台时间线才开放该次运行的逐轮证据。登记时应核对可公开范围，包括起点快照、失败候选、生成说明和评测器附件。外部引用不直接导出为基线。生成产物和说明仍可能含有输入内容，所有者需自行控制。
- 按当前检查点的祖先顺序核对已完成选优或验证的轮次。核对生成与验证操作键、成功回执、产物描述和报告归属，逐轮重算选优。只返回核实过的记录，链路不全时标注 `partial`。缺少交付所需的回执时拒绝确认交付。列表不读取完整历史。
- 返回 `rounds` 中每项的 `round`、`candidate` 摘要、`verdict`（通过、失败、指标无效或验证中止）和 `selected`（当轮成为最佳）。可选 `metrics`、`baseline`、`report`、`attachment`。最后三项均为可通过产物接口读取的摘要。专业报告使用评测器的 `diagnosticsRelativePath`，工作台只提供安全文本预览和附件下载。大文件受现有读取上限约束。
- 编译的 `generator` 或修复的 `fix` 可启用 `strategy: true`。命令生成器同时写入 `strategy.txt`，可写 Codex 用最终回答描述实际改动。该项成为受信节点输出契约的一部分，须核对新的节点摘要。仅展示同一生成回执中的短文本（上限 8 KiB），标明 `workflow` 或 `agent`。成果视图的 `strategy` 取已交付说明的前 120 个字符，`strategySource` 指明来源。描述不构成验证结论，亦不自动写入 Memory。未开启此项时原输出契约保持不变。
- [本地示例](../../examples/autonomous-runs/run.py) 用独立解释器逐一检验 256 个输入，Python 回读获选实现、原始基线和验证明细。工作台可按轮比较文本及查看外部报告，超出预览规模时只提供文件。

## 向运行中的 Agent 提供建议

- 登记项可用 `task.guidance` 指定允许接收者，首项为默认角色。例如 `["fix","diagnose"]`。仅允许已经接纳且未占用建议端口的 Agent 节点。范围和顺序绑定到任务版本。增改端口后须重新核对节点许可和预授权。
- 通过 [Python 客户端](../../clients/README.md#suggestions-while-a-run-is-active) 或 `workflow.suggest` 发送。独立客户端可在原客户端执行期间写入。每条最多 2048 UTF-8 字节，每个角色最多积压 8 条，每次运行最多 64 条。幂等键在单次运行内唯一。相同请求可在结束后核对，内容或角色变化返回冲突。
- 每次匹配调用在准备输入时用回执库事务领取待送达项，按持久化顺序确定接收者。空领取同样固定。审批、恢复和实际执行均绑定同一份 `adfGuidance` JSON 标准输入，已准备好的调用不被追加。建议不改长期资产、Memory 或执行权限。
- `guidance.messages` 区分待送达 `pending`、已绑定 `reserved`、有成功调用回执的 `entered`、外部效果不明的 `uncertain` 和结束前没有进入调用的 `undelivered`。送达不代表采用。终止或取消后拒绝新建议。
- 工作台的 `--allow-guidance` 单独允许发送和查看正文。默认仅显示角色和投递状态。启用 `--allow-decisions` 后，待审批调用的确切输入包含已经绑定的建议，供审批者核对。

## 本机工作台

已有 `serve-stdio` 工作区可以直接查看。单次运行目录用 `--policy`，工作区用 `--registry`，两者互斥。默认只读。授权启动任务后，工作台也可初始化全新的空工作区。

```sh
adf web --registry profiles.json --data-dir workspace --open
adf web --registry profiles.json --data-dir workspace --allow-run --allow-decisions --allow-cancel --allow-resume --open
```

登记表的路径相对于文件所在目录。每个预设的 `config` 和 `policy` 由本机所有者配置。可选的 `title` 和 `description` 会显示在界面，分别最多 80 和 320 个字符。缺少标题时使用预设名。请勿在展示字段中写入凭据或其他私密信息。

```json
{
  "repair": {
    "title": "修复订单导出重复记录",
    "description": "按订单编号核对重复记录，修复前确认合并规则。",
    "config": "repair.yaml",
    "policy": "owner-policy.json"
  }
}
```

- **刷新** 每次请求重新读取本机注册表。撤销逐轮证据授权后，后续请求不再提供相关摘要、时间线和附件。已接收的提交在启动前再次核对预设，注册变化时拒绝派发。已完成请求仍可幂等查询。列表复用已结束和暂停待审的摘要。运行清单、图、回执、策略或已绑定的执行程序变化时重新读取。待审项还会检查当前写入者，接手期间不提供重复审批。详情、审批正文和写操作始终直接核对当前运行。
- **增量传输** 工作台在 `GET /api/workspace` 携带 `X-ADF-Dashboard` 请求上一版列表的变化。首读传 `initial`，此后使用上次响应的同名头。宿主每次重新检查运行绑定和授权。只有版本匹配时，`runs` 中的数字才引用上次列表的下标，对象表示新摘要，`null` 列表表示所有行不变。列表按本次顺序重建，缺席的运行立即移除。权限、预设和视图每次完整返回。省略请求头或版本失效时返回完整列表。此标识仅用于传输，不授予访问权，也不影响 stdio 和 Python 接口。
- **日常** 空工作区有预设时提供启动入口，其余任务从外部工作流启动。「成果」展示交付进度和一个优先入口。先提示需要处理的请求，其次是进行中的任务和最近交付。打开请求只查看详情，确认诊断和允许一次助手调用分别需要明确操作。审批中可展开指令、技能和可查询的经验。
- **查看结果** 从「成果」打开独立详情，返回列表时保留当前标签页的视图、搜索、筛选和已展开的交付记录。「运行」用于连续查看多次运行，宽屏保留侧栏。运行中显示当前步骤。已交付的优化任务若轮次记录完整、获选且通过验证的候选与交付文件一致，则直接展示该轮策略、成绩和对比入口。展开每轮方案可查验证明细，并在趋势图上选中该轮。点趋势图中的成绩也能定位到对应方案。通过「在运行中查看」进入同一次运行，保留链接指定的轮次。「自主表现」可打开首次运行的成绩，返回时保留对应视图的比较组。
- **多种任务** 使用各自视图的分组字段命名。切换视图后，其他运行仍可使用匹配的共享视图标识。成果页单独提示当前视图之外的待办。使用[本机示例](../../examples/autonomous-runs/README.md)复现优化和修复并存时的查询、指导与审批。
- **开发** 从右上角工作台选项切换到开发视图，查看执行时间线、经验检索记录、固定版本和历史对比。可收起左侧任务列表，点击趋势图上的轮次定位评测。键盘可用左右方向键、Home 和 End 移动，按 Enter 选择。切换模式不会改变授权。
- **文件预览** 以纯文本展示内容。小型、列结构一致的 JSON 记录数组和简单逗号分隔表格还可切换表格视图。下载时用任务名、文件用途和本机时间区分不同运行。仅对可识别的 JSON 和简单数据表建议相应扩展名，其他内容按文本或二进制保存，始终保留原始字节。
- **运行关系**「成果」和「运行」都可切换到「关系图」。成果按当前视图的范围与任务标识归组，运行列表保留全工作区的运行。独立尝试并排显示，只有记录了来源的探索或重跑才会连线。实线从指定轮次的方案或状态分支，虚线表示用当前预设重跑。编号按工作区可见运行的启动顺序生成。两页均可搜索 `#7` 定位第 7 次运行。编号仅用于当前工作区内浏览，记录变动时可能变化，持久链接使用运行句柄。可在工作台链接的会话片段中加 `&page=relations` 直接打开。
  - 「只看分支和重跑」、搜索和状态筛选保留视图范围内的祖先，标为「来源」，不计入匹配次数。视图外或不可用的来源不在成果图中补造节点。关系图展示全部匹配尝试，独立于列表的最佳交付折叠。
  - 打开「关联运行」定位当前项，点探索起点可查看来源轮次。对比入口比较的是两次运行各自的最佳交付，仍按原有的输入、评测与可复现条件决定能否显示差值。
- **新建任务** 和 **再运行一次** 均要求 `--allow-run` 和可直接启动的预设。工作台不代填任务参数。重跑使用当前预设的输入独立提交，保留原记录，不继承原方案或流程状态。**继续运行** 要求 `--allow-resume`，只允许从已核对的中断位置继续。审批和停止见[查看和取消](#查看和取消)。
  - 工作台 `POST /api/workspace/runs` 可额外提供 `rerunOf`，值为同一工作区、同一预设的源运行句柄。来源参与幂等校验，仅用于展示，不改变输入、预授权、任务元数据或评测分组。普通提交的请求及幂等键保持兼容。
  - 先认领提交，再将源运行 ID 单独写入私有的 `bindings/<新运行 ID>.rerun`，随后发布原格式的预设绑定。未发布的绑定不显示。缺失、不可读或不匹配的关联记录不提供重跑连线，不按名称、时间或成绩猜测。历史运行不回填。
- **共享历史** 同一所有者可在本机用多个 stdio 进程和工作台并行处理不同运行。工作区首次初始化受短锁保护，SQLite 事务只覆盖登记和结果写回。每次推进独占该运行的 `host.lock`，同一次运行有其他执行者时返回 `driver_busy`。查询不获取执行锁。取消仍按回执与进程组确认。工作台关闭不影响外部启动的任务。
- **中断与重试** 使用相同提交键和原请求重放已完成响应。尚未确认的请求保持待核对，不会派发第二次。可用 `workflow.locate({idempotencyKey})` 取得已登记的 `runId` 与 `profile`，再用 `workflow.status` 读取当前状态。登记不代表已经执行。缺少绑定或清单时，检查目录和外部副作用，不能在原目录二次启动。审批请求同样绑定幂等键与当前中断标识。
- **执行证据** 只显示当前检查点父链上可确认的步骤，缺失时标注记录不完整。验证失败或没有成绩的轮次不进入有效曲线。最佳方案交付前不开放最终文件。未通过验证的修复候选单独标明。历史对比仅在两次优化都已交付、支持复现，且工作流、输入、评测器绑定、指标、方向和单位一致时显示差值。对比不构成受控实验、验收或发布。

工作区专用的 `--allow-memory` 允许核对每轮方案、验证结果、历史目录摘要和可查详情。工作台会区分仅原任务可见的说明与按 `memory.context` 共享的内容，可另开 `--allow-feedback` 纠正或撤回。两个开关均默认关闭，详见[经验追溯](workflow-memory.md#工作台追溯与纠正)。查看资产变更需要追加 `--allow-rsi`。验证和发布通过 `--allow-validate` 与 `--allow-publish` 独立授权，详见[对照与发布](workflow-rsi.md#工作台中的对照与发布)。

#### 工作流预览与运行回放

在工作区打开「工作流」，可以在没有运行记录时查看内置定义和可用预设。点选节点查看条件、去向、执行器和输入输出。切换到「全部分支」或「节点清单」可以检查默认折叠的出口。预设显示声明的角色和预算，已登记运行显示实际绑定的执行器和端口。

图结构来自 LangGraph 编译结果的 `getGraphAsync()`。预览和执行共用 `StateGraph` 定义。内置图使用具名条件路由和节点 `metadata.adfStep` 描述公开的状态字段。Mermaid 下载使用同一份公开投影，不序列化原生图中的运行对象或其他元数据。

受信的 TypeScript 宿主可以在启动时注册额外的只读预览。下面的 `compiled` 是宿主自行编译的 LangGraph 图。

```ts
import { serveWorkbench } from "@adf/cli"

await serveWorkbench(["--registry", registry, "--data-dir", directory], {
  previews: [{
    id: "quality-check",
    title: "质量检查",
    publicRoutes: ["accept", "retry"],
    getGraphAsync: () => compiled.getGraphAsync()
  }]
})
```

- `id` 在本工作台内唯一，匹配 `^[a-z][a-z0-9_-]{0,62}$`。可选的 `title` 最多 128 个字符。注册在宿主进程内完成。浏览器、YAML 和登记表均不能提供代码路径。可同时传入 `submitter` 与 `plans`，已有的位置参数调用仍可用。
- 宿主应选用可公开的节点标识符、标题和状态字段。节点名允许字母、数字、下划线及非首位的点和短横线，最多 96 个字符。只有列入 `publicRoutes` 的条件标签才会展示。路由、角色和字段名以 ASCII 字母开头，后续可用字母、数字、下划线和短横线，最多 64 个字符。
- 可将 `stepMetadata<typeof State.State>()`（从 `@adf/runtime/host` 导入）返回的函数用于 `addNode` 第三个参数，例如 `step({ worker: "check" }, ["input"], ["report"])`。它只声明节点类型、角色和读写字段名。缺少注解时仍可看拓扑。
- 仅工作区模式提供预览目录。工作台按需并发读取定义，每项异步读取最多等待 2 秒。超时的读取会继续，刷新时可使用迟到的结果。工作台实例缓存成功的投影，单项失败不影响其他图。宿主须提供只读、不会阻塞事件循环的回调，更改定义后重启工作台。
- `previews` 只提供图的预览，不会创建预设、接入外部运行记录或授予执行和审批权限。预览和历史都可提供 `nodeLabels`，将节点 ID 映射到最多 64 个字符的公开短名称。图的连接和回放仍按原 ID 解析。

运行详情中的「工作流图」沿当前检查点的父链回放。`flow.steps` 保留同一步的节点列表，`next` 单独列出待处理项。任务已经写入结果、后继检查点尚未提交时，标记 `partial` 并等待下次刷新。沿用历史基线的准备节点按状态处理展示。一个超级步可以包含多项并行任务。重复派发的任务数与跨轮执行次数分开显示。待处理节点不计入已完成步骤，历史缺失会提示。多个分支无法从检查点唯一判定时，不标记推测路径。回放不参与调度、恢复和验收。

「性能趋势」按轮次展示有效指标。`trend.metrics` 描述指标、单位和可选方向及目标，`points` 按 `round` 提供读数和可选的选中标记。失败或缺失的读数留空，零值有效。叠加趋势需要满足上面的可比条件并具备完整历史。修复任务可比较相邻检查点的耗时，包含排队或审批等待，不产生优化成绩差值。轮次证据与产物继续遵守各自的授权。

#### 接入外部运行历史

受信宿主可以给工作区传入 `histories`。每项是一条只读记录。宿主负责核对外部运行的来源、版本与访问范围，从已提交的检查点提取可公开的步骤。下面的 `compiled` 对应当次运行的图，`registry` 和 `directory` 指向已初始化的工作区。只展示外部记录时，可以用内容为 `{}` 的登记表和空目录运行一次 `adf serve-stdio --registry profiles.json --data-dir workspace < /dev/null` 初始化，然后以只读方式启动工作台。

```ts
import { serveWorkbench, type WorkflowHistory } from "@adf/cli"

const sample: WorkflowHistory = {
  workflow: "sampling",
  key: "trial-7",
  title: "采样实验 · 第七次",
  graph: await compiled.getGraphAsync(),
  nodeLabels: { sample: "采样", check: "复核" },
  steps: [
    { nodes: ["__start__"] },
    { nodes: ["sample", "sample"], round: 1, observation: "完成两次采样" }
  ],
  next: ["check"],
  paused: true,
  partial: false,
  trend: {
    metrics: [{ key: "latency", label: "耗时", unit: "ms", direction: "minimize", node: "sample" }],
    points: [{ round: 1, metrics: { latency: 6 } }]
  },
  match: { source: "input-v1", evaluator: "timer-v2", cohort: "batch-3" },
  ratioMetric: {
    key: "latency", label: "相对速度", unit: "ms", direction: "minimize",
    samples: { first: 4, second: 8 }
  }
}

await serveWorkbench(["--registry", registry, "--data-dir", directory], { histories: [sample] })
```

- `workflow` 遵守预览 ID 规则。同一工作流的 `key` 必须唯一。新旧版本可以共用工作流名。预览和历史可分别注册，旧记录始终显示它自己的图。注册时复制公开字段，重复键或非法数据会使启动失败。`partial`、`paused`、`failed` 等标记只接受布尔值。重启宿主可替换这批记录。
- 回放时，`steps` 中的每个元素对应一个已提交的 LangGraph 超步。保留并行任务的重复节点名。`next` 单列尚未完成的节点，`paused` 表示中断，`failed` 表示错误。缺失父链或仍有未合并写入时置 `partial: true`。可选 `updated` 为时间戳，`limit` 为轮次上限。`note`、`observation`、节点名、字段名和指标文字会显示给工作台用户，不能包含私有信息。
- 仅在宿主能确认输入、评测规则和配对组时提供 `match`。两条记录的工作流和三项条件均一致、轨迹完整且无错误时，才按相同指标键、单位和方向叠加趋势。趋势轮次严格递增，第 0 轮表示基线。保留未运行和缺测的区别。缺少可比条件时只并列展示摘要。
- 可选 `ratioMetric` 用独立的样本读数比较两次运行。样本按标识匹配，读数必须是有限正数。若任一侧声明该指标，双方的指标键、单位、方向及样本集合必须一致。越小越好的指标逐例计算基准值除以对照值，越大越好的指标取倒数。`paired` 返回几何平均、改善数、持平数和回退数。大于 1 表示对照改善。允许比较仍待确认的完整观测，不推断交付或验收结果。
- 浏览器只获得公开投影和配对汇总。`key`、配对条件原文、样本标识和逐样本读数留在宿主。`phase: "recorded"` 的记录只在本工作台可见，不写入工作区回执，不计入交付进度或自主表现。即使工作区可写，也不能审批、取消、恢复、派生、重跑或下载这些记录的产物。外部记录和本地运行分别对比。

#### 成果视图

有运行记录且出现任务绑定或已保存视图时，工作区默认打开成果页。旧预设仍可从运行列表进入任务详情。登记了动态输入的任务通过 Python 或 CLI 提交，预设启动界面只展示无需用户提供输入的配置。

- 交付进度按整个视图统计。任务标识完整时按任务显示，一个任务有一次交付即算已交付。未分组或存在缺失标识时按运行显示。表格上方的搜索和状态筛选只缩小列表范围。当前视图外的待办另行标明，不计入视图内的交付进度。
- `adf.view/v1` 只声明如何查看结果。Python 可通过 [View](../../clients/README.md#result-views) 保存基础视图，网页可切换、搜索、筛选、排序或调整列。只有工作区开启 `--allow-views` 后才可另存个人视图。名称相同也不会覆盖原定义，按内容与类型区分，同内容重试返回同一标识。工作区为本机单用户，个人副本可被同一所有者的其他客户端读取。
- 字段包括 `metadata.*`、`metrics.*`、`usage.rounds`、`outcome`、`profile`、`workflow`、`title`、`phase`、`score`、`targetMet`、`registered`、`updated` 和 `revision`。元数据按层读取自有属性，指标名保留点号。仅支持标量过滤，条件之间取交集。排序时空值在末尾。列和分组字段分别至多 12 个和 6 个，图表支持 `bar` 和 `dot`。
- `groupBy` 的字段组合定义稳定任务身份。字段不完整或为空时，运行单列并计入 `ungrouped`，不合并为同一任务。未指定分组时只统计运行。先应用视图筛选，统计全部匹配记录，再分页。未启动的登记不进入结果统计。预算用尽时按宿主核验的交付状态判定成败，不能从工作流名称或已有分数推断。旧格式沿用交付文件和验证状态。已交付、失败、需处理、已停止和进行中分开计数，得分为零和缺少得分分别呈现。首次自主能力的评估使用独立口径。
- 开启 `bestPerTask: true`（Python `best_per_task=True`）需要非空任务标识。在每项任务中仅合并工作流、输入、评测、指标和方向一致的可复现交付，按主指标方向保留最佳行。若提供 `ratioMetric`，还要求指标键、单位、方向和样本 ID 集合相同。样本顺序可以不同。非法读数、缺少一侧样本或样本不匹配时分别展示。并列时先登记者优先，同一登记时间以稳定的运行标识排序。可展开全部同组交付。缺少标识、无法比较、未交付和需要操作的运行分别展示。默认返回全部运行。此选项只影响展示和分页，不改变自主表现。
- `summary.runs`、`summary.delivered` 按原始运行统计。`summary.deliveredTasks` 为至少交付过一次且身份完整的任务数，`summary.visible` 为分页前可见行数。收拢的行附带 `best.count` 和 `best.ties`，分别表示该组交付数、并列最佳的数量。选优在分页之前完成。
- 登记项可通过 `task.metrics` 指定每个指标的 `label`、可选 `unit`、`direction` 和同一份验证报告内的 `baseline` 指标名。交付指标来自获选候选，基线缺失时不填零。没有配置原始基线时可显示明确标注的首轮变化。预设、用户元数据和指标都是同一所有者可查看的内容，勿写敏感信息。

#### 自主表现

`adf.analysis/v1` 提供只读 `workflow.analyze({view,pair?})`。传视图或其标识。用非空的 `groupBy` 识别同一任务，选填独立的 `compareBy`。仅支持 `metadata.*`、`workflow`、`profile` 和 `revision` 这类稳定字段。业务标识与分组值由使用者保证一致。比较组默认按名称自然排序取前两项，可传两个不同的值 `[基准组, 对照组]` 调整顺序。

1. 用稳定字段确定观察范围，按工作区提交回执顺序取各任务在每组的首次独立运行。状态和成绩等条件在 `ignoredFilters` 列出，搜索和分页也不改变分析。身份不全的运行计入 `unidentified`。重试和分支分别汇总，成本仅包含新增轮次、已启动进程和其中的 Agent 调用，缺失用量单列。Agent 进程数不代表模型请求数。
2. 各组以已结束且可核实的首次运行作为分母，包含失败、拒绝、停止和中途接受指导的任务。未完成、投递不确定、缺少固定条件或未固定引用另列。自主交付按首次指导前已验证的最佳成果计算，最终交付按该次运行实际交付计算。只统计实际进入调用的建议，人工审批不算指导。对中途收到建议的编译任务，重新核验此前的评测，分析接口不返回建议正文或产物。空分母返回 `null`。
3. `comparison` 的配对统计仅包含双方首次运行的输入、预算、评测、指标与方向、执行环境与 Memory 快照相同且可核实的配对。缺组、无法核实、未完成和条件不同分开计数。双方均有自主成绩且基准非零时，按指标方向计算差值与基准绝对值的比率，返回算术平均 `meanGain` 和测量对数 `measured`。日常分析不能替代 RSI 的独立验证。
4. `comparison.samples` 按提交顺序附上最多 40 对双方均已启动的首次运行，提供各自的 `id`、可核实的自主 `score` 及该对的 `status`。Web 使用运行句柄，stdio 使用运行 ID。对于 `different`，可选的 `differences` 仅列出可核实的差异类别（`input`、`setup`、`policy`、`runners`、`memory`、`objective`），不返回对照指纹。缺少类别不表示条件相同。条件不同或未完成的样本仅供逐项查看，只有 `paired` 进入配对统计。抽样上限不影响分母、排除项和收益计算。记忆有无本身是变量时，可查看两组实测及各自的经验来源，不能从这张表归因。

#### 浏览器接口

工作台绑定本机回环地址。入口链接中的会话令牌会移入本标签页的会话存储。浏览器禁用存储时仅在当前页面有效。私有启动器可在入口链接的片段末尾追加 `&page=learning` 直达「经验与改进」。仅识别这一固定入口，仍需原有的 `--allow-memory` 权限。请勿分享该链接。所有接口检查宿主和令牌，写请求另需精确同源与显式授权。连接中断时页面标记旧记录，撤下待审正文和写入操作。会话失效后清空视图。浏览器不能上传模板、路径、策略、脚本或凭据。

| 方法与路径 | 作用 |
|---|---|
| `GET /api/workspace` | 权限、预设、视图、按更新时间排序的运行摘要 |
| `GET /api/workspace/workflows` | 只读预览列表，包含 `id`、可选 `title` 及可用时的 `definition`（节点、边、公开注解） |
| `POST /api/workspace/analysis` | 传 `view` 和可选 `pair`，最多 64 KiB，按首次运行重新统计，只读 |
| `POST /api/workspace/views` | `view` 视图定义，最多 64 KiB，另存为个人副本 |
| `GET /api/workspace/runs/:id`、`…/:id/history` | 详情。历史请求可附带时间线、`flow` 和 `trend`。仅可审批时返回待审正文或诊断引用 |
| `GET …/:id/compare/:other` | 两次运行的结果和条件核对，可比且有完整数据时附带 `trends`，外部记录可另带 `paired` |
| `GET …/:id/artifact/:digest` | 当前获准的文件，最多 1 MiB |
| `POST /api/workspace/runs` | `profile`、`revision`、`key`。登记成功返回 202 和运行句柄，执行结果看后续状态 |
| `POST …/:id/explore` | 发送 `mode`、`round`、请求 `key` 和可选预算、建议。上限 4 KiB，返回新句柄或已提交到外部队列 |
| `POST …/:id/suggest` | 发送 `text`、`key`、可选 `role`，请求体上限 4 KiB |
| `POST …/:id/decide` | 当前 `approval`、`decision`（`approve` 或 `reject`）、`key` |
| `POST …/:id/resume`、`POST …/:id/cancel` | 空 JSON 对象 |

浏览器接口供内置页面使用，外部集成继续使用版本化的 `workflow.*` 方法。原单次查看接口保持兼容。

- `id` 是工作台使用的运行句柄，单次查看使用 `current`。除单独标明的接口外，写入请求体限制为 1 KiB 的 JSON。提交和审批使用独立的请求 UUID。结果不明时先刷新核对，不自动重发。
- 预设的 `revision` 绑定模板和策略文件。列表不读取引用的输入文件，也不开启经验项目。宿主在派发前复核实际解析的模板、策略与执行程序，登记后发生变更则停止派发。`loadHostPolicy` 返回的 `sourceDigest` 来自本次解析的策略原文。运行时解析引用文件和固定版本，登记成功后仍可能准备失败。未找到运行清单时标记 `missingState`，不会在原目录重新派发。
- 审批决定已持久化而图尚未推进时标记 `decisionRecorded`，不再发送审批正文。没有活动执行端且回执可核对时，可用 `resume` 延续原决定。停止请求中断时，可再次请求 `cancel` 核对剩余进程。
- 时间线的 `intervalMs` 是相邻检查点的墙钟时间差，含等待审批和中断的时间。缺失时间或时钟回拨时省略。对比候选通过会话内的 `comparisonGroup` 匹配，计算差值时由宿主重新核对。两边都没有经验快照或发布版本时，对应的 `same` 字段为 `null`。
- 只读查看复用可执行文件指纹。设备、文件身份、大小或时间戳发生变化时重新计算。派发、审批、继续和停止均由宿主重新校验。

### Agent 与开发轨迹

`codex@1` 和 `agy@1` 都能在 `generator`、`diagnose`、`fix` 节点通过审批执行。AGY 使用 `workspace-write`、CLI 沙箱与文件交付。选择[一次浏览器登录](agent-trajectories.md#一次浏览器登录)时，节点与宿主都要授权，并强制逐次确认。macOS 和 Linux 可在各自的宿主上[复用专用登录](agent-trajectories.md#复用本机专用登录)，节点的 `loginProfile` 与私有策略中的 `AGY_PROFILE` 必须相同。复用账号不自动批准执行，也不授予轨迹读取权限。只读内联、动态 Memory、人工建议和可调文本资产仍限 Codex。独立绑定程序、隔离授权、存储范围与按尝试读取的示例见 [ATIF 2.0 开发轨迹](agent-trajectories.md)。

在节点显式设置 `trajectory: development` 且宿主启用 `allowDevelopmentTrajectories: true` 后，审批包含原件采集范围。旧 `archiveSession: true` 与完整采集互斥。新轨迹仅通过受信本机接口读取，浏览器、stdio 和 Memory 均不增加原件入口。

### Codex 的内联输入与输出

在 Codex 的 `generator`、`diagnose` 或 `fix` 节点显式设置 `archiveSession: true` 可启用本机可见活动留存。该字段进入受信节点摘要，审批展示留存范围。启动仍使用 `--ephemeral`，另加 `--json`。受管进程在内存里最多接收 256 KiB 标准输出，超限不改变退出码。只归档已完成的助手公开消息、命令退出码、修改文件和工具调用的完成状态，最多 100 项和 32 KiB 事件正文。命令参数、工具输入输出和隐藏推理不进入活动记录。消息仍可能复述输入，敏感运行应关闭。活动摘要随成功回执保存，原始事件流不写入标准输出日志或恢复回执。未捕获、截断和恢复时缺失的记录不能用来判定成败。工作台在启用 `task.evidence` 的已核验轮次展示生成或修复活动。具体入口见 [Run Archive](run-archive.md)。

对小型 UTF-8 候选，在 `generator`、`diagnose` 或 `fix` 中显式设置 `inline: true`。此模式使用只读 Codex，将工作流的文本输入（包括已绑定的最佳候选）和可选人工建议按端口经标准输入传递。含提示词、记忆目录和分隔符的输入总量不能超过 64 KiB。额外的文件型任务端口仍可供评测器等其他节点使用，内联节点不能挂载这些端口。启用 Memory 时，详情只经已授权的 Recall 工具返回。

宿主根据输出端口生成 JSON Schema。每个输出都是非空字符串，分别写入内容存储。例如开启 `strategy: true` 的编译任务返回 `candidate` 和 `strategy`，仅候选交给评测器。回复超过 256 KiB、字段缺失、多余、为空或类型错误均不交付。此模式关闭 Codex 的命令工具、插件、应用和联网搜索，仍由受管进程在标准 Agent 隔离内执行，编译和运行候选仍需 Candidate 隔离。未指定 `inline` 的模板沿用原契约。更换模式须重新核对节点摘要和预授权。

本地受管进程达到宿主时间上限时，当前调用会在对账提示中附带 `<runner>_process_timeout`，例如 `codex_process_timeout`。任务仍为 `needs_recovery`，不能据此重新派发。只有进程监控器确认超时才附带此提示。后续对账不保证能恢复当时的临时诊断。

启用 `archiveSession` 或开发轨迹后，Codex 异常退出时，宿主从完整的 `turn.failed` 末事件区分工作区路由失败（`codex_workspace_routing_failed`）、服务限流（`codex_rate_limited`）和当前模型不可用（`codex_model_unavailable`）。信号终止、截断或无法识别时使用 `codex_process_failed`。仅有模型目录刷新警告或中途重连不会改变任务判定。诊断只返回固定代码，不转发事件正文或标准错误。

### Agent 授权与审批

- 启动时传入 `--runner-executable codex=/absolute/path/to/codex` 或 `--runner-executable agy=/absolute/path/to/agy`，混用时分别绑定。模板必须指定同一程序，宿主策略须按摘要授权所有步骤，凭据按实际 Runner 分组。状态查询、审批和恢复都要传入同一参数。运行清单绑定策略和可执行文件内容，宿主必须具备真实 Agent 隔离能力。
- 默认每次调用前暂停。用 `adf status` 查看步骤、模型、权限、提示词、输入端口及信封摘要，核对后使用 `adf decide`，选择 `approve` 或 `reject`。启动前重新编译并比对摘要。批准诊断不代表批准修复，拒绝后结束运行且不派发当前任务。
- 单次查看的 Inspector 也接受相同的程序参数。工作区与 stdio 由宿主在 profile 中设置 `"runners": {"codex": {"executable": "/absolute/path/to/codex"}}`，请求方无权指定。三个入口共用同一套审批记录和进程监管。评测只接受本次运行中已提交且来源匹配的生成结果。

CLI 与 Inspector 共用 `--runner-executable ID=绝对路径`。每个 ID 只允许一次，宿主按准入表确定版本。策略文件中的 `debugCredentials` 按 ID 分组，例如 `{"codex":{"CODEX_HOME":"/private/owner/home"}}`。不要在模板或客户端请求中传入凭据。

Agent 审批使用 `kind: "agent_execution"`，通过 `runner` 携带 `id` 和 `version`，Inspector 在 `review.agent.runner` 展示同一身份。运行清单固定每个 Runner 的版本、路径和文件摘要。

登记项可以显式声明 `task.autonomous`，仅列出获准自动调用的 Agent 角色。例如编译流程可填 `["generate"]`。所有者先核对模板、脚本、工具、目录、角色、预算和隔离范围，运行 `adf describe` 查看固定节点摘要，按需补齐 `trustedExecution` 和评测许可。再次读取最终配置的 `revision`，将该摘要填入同一登记项的 `task.authorization`。此命令只描述配置，不写权限。自动范围内每次仍编译并绑定完整执行信封。变更脚本、程序、策略或端口使授权失效。删掉授权即可阻止后续派发。预授权不替代 Bug 诊断审核。

所有者须把命令与所依赖的工具链置于受控环境。宿主核对配置的可执行文件、模板资产及参数，无法推断任意 Shell 命令间接访问的所有依赖。不要将可变数据作为解释器参数或受信脚本执行，也不要在可读目录或元数据里放置凭据。

### 修复验证的退出码

`bug-triage.verify` 约定退出码 0 表示验证通过，1 表示修复未通过，其他退出码使图以 `aborted` 结束，不重试修复、不写验证反馈。验证器须把依赖缺失、配置错误和脚本异常映射到 2 或更高的退出码。该约定也适用于未启用 Memory 的运行。配置 `nonZeroExitOutcome` 的 Shell 命令将退出码保留在新回执的可选 `exitCode` 字段。旧回执按原结果恢复，缺少退出码的 Shell 拒绝不生成新反馈。

可选 `verify.regression: true` 声明一个名为 `regression` 的文件输出。验证命令通过 `{{output.regression}}` 接收目的路径，通过和拒绝时都需写出文件。工作流自行选择内容和格式，例如失败样例与实际输出。退出码仍是判定依据。工作台仅通过逐轮证据提供该附件，下载须同时满足原始任务与当前预设的 `task.evidence` 授权。后续修复需按[原件策略](workflow-memory.md#按需查阅归档原件)另行授权。

验证器可选用[短反例](workflow-memory.md#在启动目录里展示失败反例)格式，让获准的后续运行在查询原件前看到能复现差异的输入和期望值。验证结论仍由原有的报告或退出码确定。

### 跨运行反馈

在 Codex 的 `generator`、`diagnose` 或 `fix` 中声明 `memory.topics`，同时由 standard 宿主配置项目私有目录与允许的主题。详见[配置、SDK 和恢复说明](workflow-memory.md)。未声明时原有 `memories`、节点摘要与清单保持不变。启用后须授权带 `adfMemory` 输入的节点。清单增加可选 `memory`，状态返回项目内运行身份和各角色的快照摘要、条数与检索方式。审批的 `memories` 追加可读目录和全部可查详情。Codex 启动时只注入目录，详情由会话内工具按 ID 读取。

状态的 `memory.roles` 描述冻结内容，`memoryActivity` 单独汇总筛选、会话、读取、拒绝和本次反馈。后者可缺失，不能用于恢复、审批或验收。默认 Inspector 只展示计数和检索状态。显式开启审批才展示审批所需的正文。

### 选用已发布的 Prompt 和 Skill

Codex 的 `generator`、`diagnose` 或 `fix` 可用 `release` 指定[项目 RSI](workflow-rsi.md) 资产。省略时保留原始配置。裸摘要延用当前稳定指向必须与摘要一致的约束。`"stable"` 跟随已发布的稳定版本，尚无发布记录或当前版本被撤销时拒绝新启动。`{"version":"完整发布摘要"}` 显式选用仍可用的历史版本。保留原始节点配置和宿主项目策略。

首次发布前，可用 `adf describe --registry registry.json --profile NAME --scope` 检查跟随稳定版的授权范围。命令只对至少有一个角色声明 `release: stable` 的任务有效。返回 `scopeOnly: true`、配置名、工作流、`revision`、自主角色和工具指纹，不读取项目库，不返回已解析版本或可执行节点清单。所有者可以先核准该范围，另行核准具体节点。普通 `describe` 和新启动仍要求能完整解析所有版本。

同次运行的多个角色在同一个项目读事务中固定。保留 `trustedExecution` 对最终节点的精确校验。发布不会新增执行授权。跟随稳定版时，`adf describe` 的 `revision` 用于预授权，绑定原始节点、选择方式和允许范围。`resolvedRevision` 绑定本次具体资产，写入任务 `revision`。在途审批和恢复只重查原始授权范围、工具和固定清单。新建状态分支沿用原固定版本，重新检查可用性。产物分支按当前配置选用。

运行清单的 `workflow.releases` 和状态的 `releases` 记录角色与版本的对应关系。审批会分别显示 Prompt、`skills` 和 `memories`。旧运行按固定清单恢复，回滚不改变在途审批。提案、发布和回滚由受信宿主执行。工作台只在所有者显式授权后提供[固定验证计划和发布操作](workflow-rsi.md)，YAML 与 stdio 没有这些写入权限。

### 查看和取消

`adf web --data-dir DIR --policy FILE` 在回环地址启动默认只读的 Inspector（接口前缀 `/api/workflow/`），使用宿主会话令牌。页面展示当前流程、状态、公开产物及最近 20 条进程回执。只允许下载本次运行已发布的摘要。审批视图显示步骤、模型、权限、输入、提示词与经验，隐藏策略和凭据路径。状态读取使用已提交的检查点和回执，不占用执行写锁。未确认回执不能证明进程仍在运行。

- `--allow-decisions` 只允许处理当前待审批项，要求令牌及精确同源。若响应丢失，先刷新状态，勿将旧决定用于其他步骤。
- 取消使用 `adf cancel --data-dir DIR --policy FILE`，或在启动 Inspector 时单独加 `--allow-cancel`。stdio 串行处理请求，在途请求阻塞时应使用 CLI 或 Inspector 取消。
- 宿主先记录取消请求，禁止后续审批与恢复，再停止已核验的进程组。只有确认停写后才标记取消完成。若仍待核实，可再次取消以复查。外部已发生的效果不会自动撤销。

### 编译器 Prompt 对照

内部对照由宿主构造计划和可信执行适配器。两侧从同一个准备完成后的持久化检查点进入独立线程。读取时核验检查点、已提交的候选与评测信封，硬门禁失败不得作为可比得分。重启只读取结果，不重复执行。此入口不支持任意历史图分叉。

使用动态反馈时，`CompilerPromptPairPlan` 与 `ExperimentPlan` 的 `memoryDigest` 固定同一份生成节点快照，并进入实验身份。受控分支要求只读快照，`EvaluationCandidate.memoryDigest` 应与计划一致。未计划的记忆、缺失快照或两侧摘要不同均拒绝比较。静态 Prompt、Skill 和 `memories` 继续由宿主锁定可变范围与其余控制量。

[GEPA 基准](../../benchmarks/gepa-compiler-prompt/README.md) 分离开发评测和留出对照。真实模式要求逐项审批 Codex 信封，保留预算账本和冻结负载。离线矩阵与 SQLite 夹具验证采纳、拒绝、硬失败和评测器失配。另有真实 OS 隔离下使用本地 Codex 夹具的 C++ 编译测试，两者均不验证真实模型账号。
