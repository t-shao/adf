# 外部工作流接入、运行、观测与调试指南

[README](../../README.md) · [Workflow Host 契约参考](../design/workflow-host.md) · [本机审批示例](../design/quickstart.md) · [ATIF 2.0 轨迹](../design/agent-trajectories.md) · [OTel 时间线](../engineering/tracing.md) · [最小示例](../../examples/registered-workflow/README.md)

本指南面向在 ADF 中**编写、登记或直接运行自有 LangGraph 工作流**的开发者，完整串起从构图、配置可变参数、授权运行到观测与排错的端到端路径。底层协议与权限细则见 [Workflow Host 契约参考](../design/workflow-host.md)。

> **框架零内置工作流**：`@adf/runtime`、`@adf/cli` 与默认 `adf` CLI 不内置具体业务工作流。仓库内的官方参考样例均以独立 `RegisteredWorkflow` 形式位于 `examples/` 下，可直接作为开发模板对照：
> - [examples/registered-workflow](../../examples/registered-workflow/README.md)（最小文本导出与人工确认样例）
> - [examples/bug-triage](../../examples/bug-triage/README.md)（缺陷复现 → 诊断审批附件 → 循环修复验证 → 双角色 Memory 反馈）
> - [examples/compiler-opt](../../examples/compiler-opt/README.md)（迭代优化、动态目标、多指标交付、批量反馈与独立 Holdout/RSI 验收）
> - [examples/ticket-import](../../examples/ticket-import/README.md)（独立离线并行 LangGraph 样例）

---

## 1. 先选接入模式

把外部工作流接入 ADF 有三种方式，按**复用框架能力的程度**递减：

| 接入方式 | 适合场景 | 你写什么 | ADF 接管什么 |
|---|---|---|---|
| **方式 A：登记 `RegisteredWorkflow`（推荐）** | 生产自动化、需要 CLI / Python stdio / Web 工作台 / 审批 / 恢复 / Memory / RSI | `StateGraph` + `RegisteredWorkflow` 适配器 + 宿主入口脚本（调用 `executeCli` / `serveWorkbench`） | 节点准入、OS 沙箱隔离、回执与崩溃恢复、审批/取消、工作台图预览与回放、动态任务输入、Memory 冻结与写回、RSI 验收发布 |
| **方式 B：直接嵌入 `@adf/runtime/host`** | 自研调度宿主、自定义实验控制器、跳过 CLI 的嵌入式 TS/JS 进程 | 自行组装 `advanceGraph`、`workflowWorker`、持久化 checkpointer 与策略加载 | 受管执行器编译与隔离（`TaskWorker` / `LocalBackend`）、回执库、CAS 与 `RunArchive`；**准入、写锁、manifest、预算与持久化由调用方自担** |
| **方式 C：只读接入工作台（`previews` / `histories`）** | 工作流完全在 ADF 之外执行，只想在工作台预览图拓扑、回放检查点与对比指标 | 调用 `serveWorkbench(..., { previews, histories })` 传入公开投影 | 只读图展示、路径回放、趋势叠加与配对加速比计算（不写入回执、无审批/执行权限） |

> **安全边界铁律**：ADF 永远遵守**调用方选任务，宿主定权限**。无论方式 A 还是方式 C，工作流代码都必须在受信宿主进程内静态导入并登记，**绝不通过 YAML、RPC、HTTP 或 CLI 参数接收可执行模块路径**。

---

## 2. LangGraph `StateGraph` 在 ADF 里长什么样

ADF 直接使用原生 `@langchain/langgraph` 的 `StateGraph` 作为唯一调度器，不维护第二套 YAML IR 或第二个调度器。一张可在 ADF 中稳定执行、恢复和可视化的图需要满足以下约定（完整可运行代码见 [examples/registered-workflow/host.mjs](../../examples/registered-workflow/host.mjs)）：

```js
import { copyNode, executeCli } from '@adf/cli';
import { ExecutionDeclined, stepMetadata } from '@adf/runtime/host';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';

// 1. 状态必须完全 JSON 可序列化（写入 SQLite checkpointer）
const State = Annotation.Root({
  source: Annotation(),        // ArtifactRef
  bytes: Annotation(),         // number
  approved: Annotation(),      // boolean
  iteration: Annotation(),     // 可选：非负整数，<= maxIterations
});

// 2. stepMetadata 声明节点角色与公开读写字段，用于工作台拓扑预览
const step = stepMetadata();

function buildGraph({ resources, confirm, execute }) {
  return new StateGraph(State)
    // 纯状态计算节点：只读取宿主 CAS / 状态，不执行外部进程
    .addNode(
      'measure',
      ({ source }) => ({ bytes: resources().read(source.digest, 65536).byteLength }),
      step('state', ['source'], ['bytes']),
    )
    // 人工确认节点：调用 confirm() 触发 LangGraph interrupt，恢复时返回 boolean
    .addNode(
      'review',
      ({ bytes }) => ({
        approved: confirm({
          title: '确认导出',
          detail: `文件共 ${bytes} 字节。确认后保存副本。`,
        }),
      }),
      step('interrupt', ['bytes'], ['approved']),
    )
    // 受管执行节点：通过 execute() 调度已绑定角色，复用审批、隔离、回执与恢复
    .addNode(
      'publish',
      async ({ source }) => {
        try {
          await execute({ role: 'publish', key: 'publish/1', inputs: { source } });
        } catch (error) {
          if (error instanceof ExecutionDeclined) return { approved: false };
          throw error;
        }
        return {};
      },
      step({ worker: 'publish' }, ['source'], []),
    )
    .addEdge(START, 'measure')
    .addEdge('measure', 'review')
    .addConditionalEdges('review', state => (state.approved ? 'accept' : 'decline'), {
      accept: 'publish',
      decline: END,
    })
    .addEdge('publish', END);
}
```

### 写图时的 6 条硬约束

1. **状态纯数据化**：`State` 中只放可 JSON 序列化的值与 `ArtifactRef` 引用，不要放函数、类实例、文件句柄或大字节块（大内容经 `resources().putBytes()` 进 CAS，状态只传摘要引用）。
2. **`graph(operations)` 必须无副作用**：工作台预览和实际执行共用同一个 `graph()` 工厂；预览时会传入不可执行的占位 `operations`，因此绝不能在 `graph()` 构图阶段调用 `execute()`、`resources()` 或做外部 IO。
3. **操作键 `key` 必须确定且稳定**：每次调用 `operations.execute({ role, key, inputs })` 的 `key` 用于回执幂等去重与崩溃恢复。循环或并行分支中必须包含轮次、分支或业务标识（如 `` `generate/r${iteration}` ``），禁止使用时间戳或随机数。
4. **节点重放幂等**：触发 `confirm()` / Agent 审批中断后恢复时，LangGraph 会重放当前节点。节点内不要直接做未经 `execute()` 托管的外部写副作用；多次调用 `confirm()` 时必须保持稳定提问顺序。
5. **用 `stepMetadata` + `publicRoutes` + `nodeLabels` 描述公开视图**：
   - `step('state' | 'interrupt' | 'parallel' | 'disabled' | { worker: 'role' }, reads, writes)` 仅声明公开结构，缺省仍可看拓扑。
   - 只有在 `publicRoutes` 中列出的条件边路由名才会展示在工作台图上；`nodeLabels` 把节点 ID 映射为简短可读名称（≤ 64 字符），不影响实际边解析。
6. **并发限制注意**：本仓库当前 LangGraph JS 1.8.1 在动态 `Send` 搭配 `maxConcurrency: 1` 时可能漏跑分支，严禁该组合；也不要用图级并发参数代替设备执行队列配额。

---

## 3. 构造 `RegisteredWorkflow` 完整契约

在方式 A 中，你只需构造一个满足 `RegisteredWorkflow` 的对象并交给 `executeCli(args, { workflows: [...] })`（或 `serveWorkbench(args, { workflows: [...] })`）。

### 3.1 核心字段一览

| 字段 | 必填 | 作用与约束 |
|---|---|---|
| `id` | 是 | 工作流唯一标识（匹配 `^[a-z][a-z0-9_-]{0,62}$`），每个宿主实例内不可重复 |
| `revision` | 是 | **所有者的代码版本承诺**（建议用不可变版本或构建摘要）。框架不会自动检测同名同版本的代码改动；修改图逻辑、验证逻辑或输出语义时必须升级 `revision`，并保留能打开历史运行的宿主版本 |
| `title` / `nodeLabels` / `publicRoutes` | 否 | 工作台公开展示名称、节点标签与可见条件分支名（禁止写入凭据或私密信息） |
| `objective` | 否 | 静态目标对象 `{ metric, direction: 'minimize' \| 'maximize', target? }`，或参数化函数 `(parameters) => Objective \| undefined`（在绑定阶段计算一次并固定到清单）；无数值目标的流程可省略 |
| `bind(parameters, assets)` | 否 | 校验 `parameters` 并返回 `{ [role]: ExecStepNode }` 角色绑定表。无外部执行节点时可省略。所有本地资产通过 `assets` 固定进 CAS |
| `evaluation(parameters, nodes)` | 否 | 缩小可比性与 Memory/RSI 契约范围：返回 `{ roles, conditions, candidateInputs? }`。列出所有参与评测的角色与非节点固定条件；未声明时默认把全部 `parameters` 与全部绑定节点纳入比较指纹 |
| `graph(operations)` | 是 | 返回未编译的 `StateGraph`（暴露 `.compile({ checkpointer })`），由宿主在运行时注入 SQLite checkpointer |
| `initial(input)` | 否 | 将宿主传入的 `{ runId, source, maxIterations, parameters, nodes }` 映射为图初始状态；省略时原样传入 `input` |
| `review(value, values, evidence)` | 否 | 将原生 `interrupt(...)` 载荷投影为公开的 `{ title, detail, artifact? }`；其中可选 `artifact: WorkflowOutput` 经宿主核验后作为 `approval.artifact` 供审批者查看下载（`confirm()` 也支持附带 `artifact`） |
| `complete(values, evidence)` | 是 | 图进入终态后核验业务证据并返回终态结论（`completed` / `verified` / `rejected` / `aborted` / `no_valid_candidate`）；`verified` 支持 `outputs`、`score`、多指标 `metrics` 与 `ratioMetric`；除 `aborted` 外均可返回单条或数组 `feedback`（宿主按每条验证回执独立判定并幂等写入，可选 `recipient` / `recipientAttempt` 归因上游角色） |
| `evidence(values, evidence)` | 否 | 按检查点返回受宿主核验的轮次/步骤引用（`WorkflowRound`：操作键、角色与端口），用于开启 `task.evidence` 后的历史证据与 `artifact` 分叉探索；宿主复核所有回执与产物权限，绝不信任未核验摘要 |
| `trend(values)` | 否 | 从公开状态投影轮次/阶段指标曲线（`TrendSeries`），仅允许有限数值与公开说明 |

### 3.2 内置节点构造器（`@adf/cli`）

在 `bind(parameters, assets)` 中可直接复用框架导出的节点构造器：

- `copyNode(inputPort, outputPort)`：安全的受控文件复制节点（常用于固定基线或交付复制）。
- `commandNode(config, name, inputPort, outputPort?, extraInputs?)`：受控 `shell-exec` 命令节点（`executable` 必须为绝对路径，`args` 中用 `{{input.<port>}}` / `{{output.<port>}}` 绑定端口）。普通 Shell **不提供 Agent/Candidate 沙箱**，严禁直接执行不受信候选代码。
- `generatorNode(config, role, inputPort, outputPort, assets, extraInputs?)`：受控生成节点，支持 `runner: 'shell-exec' | 'codex' | 'agy'`，以及 `prompt`、`memories`、`memory`、`release`、`strategy`、`permissions`、`inline`、`archiveSession`、`trajectory`、`browserLogin`、`loginProfile`、`executable`、`model`、`timeoutMs`。
- 需要接入 `shell-evaluator` 时，直接在 `bind()` 中通过 `assets.input(...)` / `assets.text(...)` 固定 `EvalSpec` 及其引用文件并构造 `runner: evaluationRunner` 的 `ExecStepNode`；宿主会自动把实际验证解释器纳入工具指纹。

### 3.3 四个容易踩坑的真实边界

1. **`complete()` 必须是纯函数**：对已结束运行，每次执行 `status` 或工作台刷新都会重新调用 `complete(values, evidence)` 复核交付证据，禁止在里面写文件、发请求或产生副作用；未结束的运行不会调用 `complete()`。
2. **`WorkflowInput` 不含任务 `metadata`**：`initial(input)` 只收到 `runId`、`source`、`maxIterations`、`parameters`。业务分组用的 `metadata` 只服务工作台视图和统计分析，不会自动注入图或 Agent。
3. **`generatorNode` 不直接接受 `skills` YAML 字段**：审批界面中看到的 `skills` 来自项目 RSI 已发布的版本资产（通过 `release: "stable"` 或 `release: { version }` 解析注入），不是手写在 YAML 里的字段。
4. **交付必须指向已提交回执**：返回 `status: 'verified'` 时，`outputs` 至少包含一项 `{ role, key, port, name?, kind? }`，且宿主会逐项核对角色、节点、端口与回执中的文件摘要；`outputs[0]` 作为主交付物。

---

## 4. 可变参数与动态输入怎么配置

ADF 把“可变项”严格分成三层，不同层决定**是否需要重签策略**以及**如何影响可比性**：

| 层级 | 配置位置 | 变化频率 | 是否影响节点摘要/策略 | 典型内容 |
|---|---|---|---|---|
| **L1：预设固定参数** | `preset.yaml` 中的 `parameters: { ... }` + `budget.maxIterations` + 默认 `input` | 按实验方案/环境预设修改 | 影响 `bind()` 生成的节点时需要重新核准 `trustedExecution` | Runner 选择、命令参数、评测器路径、阈值、Prompt 模板、静态 `memories`、Memory 主题 |
| **L2：每次运行的动态任务输入** | `profiles.json` 声明 `task.inputs` schema；每次通过 `adf submit` 或 Python `Client.run` 传 `inputs` / `metadata` / `budget.rounds` | 每次提交任务都可变 | **不需要**修改 YAML 或重签策略 | 待处理文件/源码（`text` / `json` / `file` / `directory` / `git`）、业务标签 `metadata`、单次轮次预算 `budget.rounds`、运行中建议 `guidance` |
| **L3：受治理的 Agent 资产** | `generatorNode` 中的 `memory: { topics }` 与 `release: "stable" \| { version }` | 随项目学习与 RSI 发布演进 | 节点授权仍按最终展开摘要核验（预授权范围可用 `describe --scope` 核准） | 冻结的 Memory 经验快照、已通过独立验证的 Prompt / Skill 稳定版本 |

### 4.1 预设 YAML（L1）示例

```yaml
template: text-export     # 对应 RegisteredWorkflow.id
revision: v1              # 必须精确匹配已登记的 revision
budget:
  maxIterations: 3        # 1..64
input:
  text: "Hello ADF"       # 或 { path: "./sample.txt" }（相对 YAML 目录）
parameters:               # 所有自定义可变参数都放在这里（JSON 安全对象）
  maxBytes: 65536
  mode: strict
```

### 4.2 工作区动态输入（L2）示例

在 `profiles.json` 中为预设增加 `task` 块，即可把同一套预设和策略复用到成百上千个动态任务：

```json
{
  "export": {
    "title": "文本导出",
    "config": "preset.yaml",
    "policy": "policy.json",
    "task": {
      "inputs": {
        "source": { "kind": "text", "entry": true },
        "rules": { "kind": "json", "roles": ["publish"] }
      },
      "guidance": ["publish"]
    }
  }
}
```

- 标有 `"entry": true` 的文件型输入会替换预设默认 `input`，直接作为 `WorkflowInput.source` 进入图。
- 其余声明了 `roles` 的额外输入会以 `task_<名称>` 端口注入对应角色节点（工作区中位于 `task/<名称>`），不自动广播给其他角色。
- `mode` 默认 `snapshot`（写入 CAS）；大文件/目录可选 `reference`（仅固定路径与校验身份，运行时提供只读副本；未给 `sha256` 时标记 `reproducible: false`，不进入严格对照）。

### 4.3 区分两个 `revision`

- **工作流 `revision`**（写在 `RegisteredWorkflow.revision` 和 `preset.yaml`）：由代码所有者维护，代表图与验证代码版本。
- **任务/预设 `revision`**（由 `adf describe` 输出）：由宿主根据解析后的 YAML、策略原文、执行器指纹和绑定节点自动计算，用于防止登记后配置漂移。

---

## 5. 怎么授权、运行与恢复

### 5.1 第一步：核对节点摘要并生成宿主策略

在授权任何执行节点前，先用你的宿主入口执行 `describe` 查看展开后的执行程序与 `nodeDigest`：

```sh
node path/to/host.mjs describe --registry profiles.json --profile export
```

> **注意路径差异**：Web 工作台列举预设列表时只给本地文件分配不透明引用、不读文件内容；而 CLI `describe` 会调用 `taskDefinition()` 实际解析配置引用的资产并计算精确节点摘要。因此 `bind()` 中切勿根据输入文件的内容或摘要动态决定执行器种类。

审阅输出后，把获准的 `runner` 和 `nodeDigest` 写入 `policy.json`：

```json
{
  "trustedExecution": [
    {
      "runner": { "id": "shell-exec", "version": 1 },
      "nodeDigest": "<describe 输出的 64 位摘要>"
    }
  ]
}
```

- 策略文件按**原文字节**计算摘要，哪怕修改空白字符也会使旧运行校验失败。
- 若使用 `codex` 或 `agy` 等 Agent，运行命令须显式传入 `--runner-executable codex=/abs/path/to/codex`（工作区模式在 `profiles.json` 或宿主登记中绑定），并满足 `standard` 隔离要求。

### 5.2 四种运行方式

1. **单次 CLI 运行（独立目录，无工作区注册表）**
   ```sh
   node host.mjs run --config preset.yaml --policy policy.json --data-dir ./run-1
   node host.mjs status --policy policy.json --data-dir ./run-1
   # 看到 waiting_approval 时读取 approval.id 并决定：
   node host.mjs decide --policy policy.json --data-dir ./run-1 --approval <ID> --outcome approve
   # 进程中断后恢复 / 主动取消：
   node host.mjs resume --policy policy.json --data-dir ./run-1
   node host.mjs cancel --policy policy.json --data-dir ./run-1
   ```
2. **工作区 CLI 提交（多任务、动态输入、幂等去重）**
   ```sh
   node host.mjs submit --registry profiles.json --data-dir ./workspace --request req.json
   node host.mjs status --registry profiles.json --data-dir ./workspace --run-id <RUN_ID>
   node host.mjs decide --registry profiles.json --data-dir ./workspace \
     --run-id <RUN_ID> --approval <ID> --outcome approve --idempotency-key <KEY>
   ```
3. **Python 客户端（通过 stdio RPC `adf.rpc/v1` 驱动自有宿主）**
   ```python
   from adf_client import Client

   with Client.local(
       workspace="./workspace",
       registry="profiles.json",
       executable=["node", "path/to/host.mjs"],
   ) as client:
       task = client.run(profile="export", idempotency_key="export-1")
       status = client.status(task["runId"])
   ```
4. **Web 工作台 / 单次 Inspector**
   ```sh
   # 工作区模式（默认只读，按需开启显式写开关）
   node host.mjs web --registry profiles.json --data-dir ./workspace \
     --allow-run --allow-decisions --allow-resume --allow-cancel --open
   # 单次运行查看模式
   node host.mjs web --policy policy.json --data-dir ./run-1 --open
   ```

---

## 6. 方式 B：直接嵌入 `@adf/runtime/host`（不经 CLI）

如果你已有自己的服务进程、任务队列或实验编排器，可直接调用 `@adf/runtime/host` 驱动原生 `StateGraph`（完整测试参考 `packages/runtime/tests/graph-session.test.ts`）：

```ts
import { advanceGraph } from '@adf/runtime/host';

const compiled = workflow.compile({ checkpointer });
const session = { runId, manifestDigest, receipts, recursionLimit: 32 };

// 启动
let state = await advanceGraph(compiled, session, { action: 'run' }, () => initialInput);
// 只读查状态（不调用输入工厂、不推进图）
state = await advanceGraph(compiled, session, { action: 'status' }, () => initialInput);
// 审批后推进
if (state.gate) {
  state = await advanceGraph(
    compiled,
    session,
    { action: 'decide', approvalId: state.gate.id, outcome: 'approve' },
    () => initialInput,
  );
}
```

直接嵌入时，**宿主调用方必须自行负责**：
- 加载并校验 `HostPolicy`、节点摘要、工具指纹与隔离能力；
- 持有目录级写锁（`FileLock`），确保同一 `runId` 同一时间只有一个写入者；
- 持久化并核验运行清单 `manifestDigest`、`ReceiptStore` 与 `BlobStore`；
- 进程内禁用环境变量触发的隐式 LangChain/LangSmith 追踪（避免状态外泄）。

---

## 7. 怎么观测

ADF 严格区分**三类观测信号**——可观测信号绝不参与执行决策、崩溃恢复或验收：

### 7.1 Web 工作台与 Inspector（日常首选）
- **工作流预览（「工作流」页）**：无运行记录时即可渲染已登记图的拓扑、条件分支（`publicRoutes`）、节点标签（`nodeLabels`）、`stepMetadata` 读写字段与预设绑定的执行器，支持导出 Mermaid。
- **执行路径回放（运行详情 →「工作流图」）**：沿当前检查点父链重放每个 LangGraph 超步（`flow.steps`）与待处理节点（`next`）；若任务已写回执但后继检查点未提交，会标注 `partial` 提示等待刷新；分支无法由检查点唯一确定时绝不臆测。
- **趋势与多运行对比**：实现 `trend(values)` 后在「性能趋势」展示各阶段/轮次曲线；配置 `objective`、完整 `evaluation()` 与可选 `ratioMetric` 后支持跨运行差值对比与逐样本几何平均加速比。
- **权限分级**：工作台默认只读；查看 Memory 详情需 `--allow-memory`，纠正/撤回需 `--allow-feedback`，查看/验证/发布 RSI 资产需分别开启 `--allow-rsi` / `--allow-validate` / `--allow-publish`。

### 7.2 旁路 OpenTelemetry 追踪（`ADF_OTEL_ENDPOINT`）
- 仅在显式设置 `ADF_OTEL_ENDPOINT`（完整 OTLP/HTTP traces URL，例如 `http://127.0.0.1:4318/v1/traces`）时启用；未设置时即使环境中存在标准 OTLP 变量也不会联网。
- 支持单次 CLI 的 `run` / `resume` / `decide`：
  ```sh
  ADF_OTEL_ENDPOINT=http://127.0.0.1:4318/v1/traces \
    node host.mjs run --config preset.yaml --policy policy.json --data-dir ./run-1
  ```
- 同一运行跨越多次 `run` / `decide` / `resume` 的 Span 通过运行目录中的随机 `trace-id` 文件值（`adf.run.correlation_id` 属性）关联。
- OTel Span 不包含 Prompt 正文、源码、stdout/stderr、审批正文或产物内容；若进程同时设置了通用 OTLP 鉴权头或 TLS 凭据环境变量，CLI 会自动禁用导出以防凭据错发。详见 [OTel 时间线说明](../engineering/tracing.md)。

### 7.3 Agent 过程摘要与 ATIF 2.0 完整开发轨迹
- **受限过程摘要（仅 Codex）**：在 `generatorNode` 设置 `archiveSession: true`（受 256 KiB / 100 项限制，不含推理和工具输入输出，随成功回执保存）。
- **完整开发轨迹（ATIF 2.0，支持 Codex 与 AGY）**：节点设置 `trajectory: development` 且私有策略顶层开启 `"allowDevelopmentTrajectories": true`（与 `archiveSession` 互斥，留出验证侧禁止开启）。仅能通过本机受信 API `withCliArchive` / `withRunArchive` + `readDevelopmentTrajectory(archive, attemptId, { python })` 按尝试读取，绝不经浏览器或 stdio 暴露。详见 [Agent 交互轨迹与 ATIF 2.0](../design/agent-trajectories.md)。

---

## 8. 怎么分析与 Debug

### 8.1 运行目录解剖

每次单次运行（或工作区下 `runs/<runId>/`）都是自包含的私有目录：

| 文件 / 目录 | 角色 | 排错用途 |
|---|---|---|
| `workflow-manifest.json` | 固定清单（`adf.workflow-manifest/v1`） | 核对绑定的 `workflow`、`revision`、`parameters`、`policyDigest`、`runners`、`memory`、`task` |
| `graph.sqlite` | LangGraph 同步检查点库 | 保存每个超步的图状态快照与中断点（决定回放和 `resume` 起点） |
| `receipts.sqlite` | 宿主回执库（`ADFR` / v1） | 记录每次受管执行尝试的幂等键、进程阶段、退出码、输入/输出摘要与审批决策 |
| `blobs/sha256/<前两位>/<摘要>` | 内容寻址存储（CAS） | 存放已固定的输入、候选产物、评测报告、诊断与归档原件（只读核查，切勿手动修改） |
| `host.lock` | 独占写锁 | 排查 `driver_busy` 时确认是否仍有活跃执行进程 |
| `trace-id` | 随机 OTel 关联 ID（仅采样时生成） | 在 Jaeger / Tempo 中按 `adf.run.correlation_id` 检索该次运行的全部 CLI 追踪 |
| `deployment.json` | 显式 `unisolated` 开发部署绑定 | 核对开发部署的同意范围与有效期 |

### 8.2 用 `RunArchive` 做离线程序化审计

不要直接解析 `receipts.sqlite` 内部表结构，优先使用公开的归档接口：

```ts
import { withCliArchive, withRunArchive } from '@adf/cli';

// 单次运行目录（--policy 模式）
await withCliArchive({ runId: 'workflow-run', dataDir, policyPath, runners }, archive => {
  const { entries } = archive.attempts();
  for (const entry of entries) {
    console.log(entry.attemptId, entry.role, entry.phase, entry.taskState);
  }
}, [myWorkflow]);

// 工作区目录（--registry 模式）
await withRunArchive({ registry: 'profiles.json', dataDir, runId, workflows: [myWorkflow] }, archive => {
  const step = archive.committed('publish/1', { id: 'shell-exec', version: 1 });
  const text = step.text('exported', 65536);
  console.log(text);
});
```

### 8.3 高频故障排查表

| 现象 / 错误 | 常见根因 | 处理方式 |
|---|---|---|
| `stale_conflict: Missing workflow registration or revision mismatch` | 用错宿主入口（未注册该图），或修改了代码/YAML 中的 `revision` | 用登记了对应 `id` 与原 `revision` 的宿主打开旧目录；新版本请使用新目录 |
| `stale_conflict: Workflow executable changed` 或策略摘要不匹配 | 修改了 `policy.json`（含空白）、替换了可执行文件或 Python 解释器 | 保留旧策略与工具只读检查旧目录；新运行重新 `describe` 核准新策略 |
| `driver_busy` | 同一运行目录已有进程持有 `host.lock`（或上次进程尚未退出） | 先核实本机是否仍有执行进程在运行；确认退出后再用 `status` 对账或 `resume` / `cancel` |
| 状态长期停在 `pending` 或工作台显示 `partial` | 进程在子步骤完成后、检查点提交前退出，或审批决定已写库但图尚未推进 | 确认原进程已退出后执行 `resume`；切勿删除 `graph.sqlite` 或在原目录重新 `run` |
| `cancel_needs_recovery` | 取消时未能确认子进程组完全停写 | 再次执行 `cancel` 复核停写；外部已产生的副作用需人工核实 |
| 恢复时报回执/参数冲突 | `execute()` 的 `key` 包含随机数/时间戳，或同 `key` 传入了不同输入 | 让 `key` 仅由确定的阶段/轮次/分支决定；保留不可变输入 |
| 两次运行在工作台无法对比，或 Memory 无法写回 | 未声明 `evaluation()` 导致参数变化破坏契约，或缺少候选/验证回执血缘 | 在 `RegisteredWorkflow` 中实现 `evaluation(parameters)` 列全评测角色与固定条件，并在 `complete` 返回合法 `feedback` |
| 受限开发机缺少 Bubblewrap / Landlock / Seatbelt 预检失败 | 当前宿主无法满足 `standard` OS 隔离条件 | 仅在专用非 root 开发账户与全新目录中按 [unisolated 开发部署](../engineering/unisolated-deployment.md)签署限时 `consent.json`；禁止把它用作隔离验收或与隔离基线比较 |
