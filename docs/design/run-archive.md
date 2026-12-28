# Run Archive

一次运行可以有多次尝试。一次尝试可以消费多份输入、产出多个文件，也可能只给出退出码。按内容摘要可以核对文件，按运行和尝试才能回答谁使用或产生了文件。业务任务、项目和批次沿用用户元数据。

## 从运行查到原件

| 要回答的问题 | 依据 |
| --- | --- |
| 使用了哪份输入、工作流、资产或记忆 | 工作区登记与运行清单。状态分支保留固定的父快照，显式重跑和探索各自有运行身份 |
| 图走到了哪里 | 当前 LangGraph 检查点及其祖先。执行已提交时，图仍可能尚未推进 |
| 哪个角色执行了什么 | 进程与任务回执、执行信封摘要、按端口保存的输入引用 |
| Agent 实际调用了哪些工具 | [ATIF 2.0 开发轨迹](agent-trajectories.md)。按运行与尝试核对原件摘要，缺失时不从活动摘要反推 |
| 哪份材料用于验证 | 验证尝试的输入、候选生产尝试、产物描述、验证结果及可选的回归记录 |
| 哪轮被选为成果 | Workflow 的选优和交付回执。通过验证的候选可能从未交付 |
| 哪条经验被查阅或支持过提案 | 冻结目录、实际 Recall 回执和提案固定的开发文档。查阅次数不能证明采纳或收益 |

[工作台目录](../../packages/cli/src/analysis/catalog.ts)从注册的工作区或单次运行进入。[WorkflowInspector](../../packages/cli/src/workflow-host.ts)以只读方式重开清单、检查点、回执与 CAS。工作流把已核验的操作组织成轮次，通用归档不要求每个工作流都有轮次。纯计算节点只依赖图记录。

## 宿主接口

已有工作区时，使用 `@adf/cli` 的 [withRunArchive](../../packages/cli/src/workspace.ts)。传入提交任务时使用的注册表、工作区目录和原始运行 ID。工作区登记和已固定的任务都需启用 `task.evidence`。在回调内可以关联输入、预算、用户元数据、分支来源、已解析的资产版本、记忆快照和执行证据。回调结束后关闭只读连接，调用方返回自己需要的投影。

```ts
import { withRunArchive } from '@adf/cli'

const steps = await withRunArchive({ registry, dataDir, runId }, (archive, run) => {
  const attempts = archive.attempts()
  return attempts.map(step => ({
    metadata: run.task.metadata,
    role: archive.context(step.attemptId)?.role,
    state: step.state,
    sequence: step.sequence,
  }))
})
```

原生 SDK 可以直接使用 `@adf/runtime/host` 的 [RunArchive](../../packages/runtime/src/host/archive.ts)。宿主验证登记、清单和读取范围后，传入同一次运行的回执库、产物库和清单摘要。两个接口都仅供受信进程内调用。不要把它们直接映射为浏览器或 Agent 的任意查询接口。

```ts
import { RunArchive } from '@adf/runtime/host'

const archive = new RunArchive(runId, receipts, blobs, manifestDigest)
const page = archive.attempts(0, 50)
for (const attempt of page) {
  const context = archive.context(attempt.attemptId)
  if (attempt.state !== 'completed' || context?.role !== 'evaluate') continue
  const evaluation = archive.attempt(attempt.attemptId)
  const report = evaluation.ref('report')
  const contents = archive.open(report, 64 * 1024)
  // 由当前工作流解释报告，并对照候选和已固定的评测契约。
}
```

直接构造 `RunArchive` 时也会交叉检查工作流清单、运行 ID、既有回执索引与部署记录。缺失、混入或改写部署记录的备份不能作为反馈使用。普通标准 v1 模板仍可读取，早期没有清单回执的模板不要求补写。直接使用本机 SDK 的非隔离 worker 没有 CLI 清单，创建时在同一回执索引固定部署摘要。首次绑定仅允许没有任务回执的目录，之前可以只读查看。已有任务的标准 SDK 备份不能补绑非隔离标记。未发布的旧非隔离临时目录若同时缺失标记和索引，与标准目录无法区分，请勿复用。完整性检查依赖可信的宿主回执存储，不能抵御同一账户同时篡改所有副本。

### 外部注册图的运行绑定

独立 CLI 的受信桥接代码在图节点中通过 `resources()` 取得宿主证据。先按本次授权核对运行 ID、清单摘要与部署，保留原动作审批、设备准入和幂等键。新运行重新授权，不得只替换历史运行 ID。以下是只接受[显式开发部署](../engineering/unisolated-deployment.md)的例子，`grant`、`node`、`role` 和 `key` 都由负责人固定。

```ts
const live = resources()
if (live.runId !== grant.runId || live.manifestDigest !== grant.manifestDigest ||
    live.archive.deployment !== 'unisolated') throw new Error('Run binding mismatch')

const result = await execute({ role, key, inputs })
const saved = live.archive.committed(key, node.runner)
const ctx = live.archive.context(saved.attemptId)
if (saved.attemptId !== result.attemptId || saved.envelopeDigest !== result.envelopeDigest ||
    ctx?.role !== role || ctx.manifestDigest !== live.manifestDigest ||
    ctx.nodeDigest !== computeCanonicalDigest(node)) throw new Error('Receipt mismatch')
```

重开时使用 `@adf/cli` 的 `withCliArchive({ dataDir, policyPath, runners, runId }, project, [registration])`，在 `project(archive)` 中复核上述部署和回执。节点摘要计算使用 `@adf/kernel`。参见[同名运行对照](../../packages/cli/tests/unisolated.test.ts)。

- 只有明确的 `unisolated` 绑定才能按此契约映射为 `isolation: none`。不接受请求正文自报的模式，不把缺字段的旧记录默认解释为授权。标准部署下普通 Shell 也直接使用宿主权限，不能由它反推出部署类型。
- 回执保存信封摘要，归档不会反解全部信封。标准 Agent 和受管 Candidate 在启动时核对具体后端，不能从 `standard` 单值推断某次调用用了哪个后端。工作流归档不能证明外部设备实际隔离、执行成功或吞吐达标。进程外接收方仍须独立验证受信来源与自身授权，无法核实时拒绝执行。

- `attempts(after, limit)` 按执行序号分页，下一页传上一页末项的 `sequence`。每页 1–200 条。索引只读状态和身份，未完成、失败或结果未知的执行也可定位。
- `context(attemptId)` 查实际角色、节点和清单摘要、信封及输入端口。每个输入只保留产物指针和生产尝试。外部只读输入仍受原始复现限制。本机执行在预留回执时通过原有 `artifact_index` 绑定输入描述，在提交结果时原子登记输出描述。嵌入式执行与 Workflow Host 共用这条路径。
- `trajectorySource(attemptId)` 仅供获准的宿主核对开发原件。标准交互视图用 `readDevelopmentTrajectory` 按需读取。旧 `session` 保持原有语义。
- `consumed(attemptId, artifact)` 同时核对生产尝试和产物指针。历史执行缺少输入索引时，`context` 和 `consumed` 返回 `undefined`。无法核对的输入不能成为新增的跨运行原件。
- `committed(operation, runner)` 还核对操作键和执行器版本。`attempt(attemptId)` 只接收本次运行中进程已成功、任务已提交、结果一致的尝试。进程成功可以对应验证拒绝。
- `output(port)` 核对生产者和已登记的产物描述，`ref(port)` 生成运行内引用。沿引用 `open(ref, maxBytes)` 时重新核对尝试、端口、摘要和实际字节。可选文本用 `text(port, maxBytes)` 读取，缺失、超限或 UTF-8 解码失败时返回 `undefined`，不会截断后充当原件。父运行的产物可以随分支复制，父运行的回执仍归父运行。
- `session(attemptId)` 读取与该次执行及信封一致的可见活动。默认不采集。可选项缺失不会推翻验证结果。

## 投影和保留

工作台只允许打开已授权、经过核对的轮次材料。经验来源和 RSI 开发依据先匹配项目目录、项目、Workflow、角色及记忆运行身份，再按验证尝试与报告摘要定位。记忆运行 ID 和工作区运行 ID 独立。旧记录缺尝试 ID 时，仅在同一运行中报告唯一才定位。检查点链不完整、尝试不符或来源有歧义时放弃轮次链接。

[Memory Policy](workflow-memory.md#按需查阅归档原件)按角色选择可跨运行查阅的少量开发原件。快照保留当时可返回的内容。撤回只改变后续选取。服务端复核查阅尝试、信封、角色快照、来源和响应摘要。运行概览和经验详情采用相同的查阅核验规则。损坏的记录标记为不完整，不计入次数，仍可核对之后的记录。回查无需重新调用模型或检索服务。留出执行使用只读记忆，开发检索、工作台来源和 RSI 提案都不从留出环境搜集材料。

系统继续由 LangGraph 和执行回执负责推进、恢复与幂等。归档查询不重放命令。OTel 信号丢失不影响归档。清理运行目录会影响原件回查，请保留需要复盘的清单、回执、图数据库、日志和 CAS。跨运行原件的授权副本还保存在项目私有库与接收运行的冻结快照里。
