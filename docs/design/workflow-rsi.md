# 从 Memory 到稳定资产

[RSI 双分支对照图](../architecture/scenarios.md#rsi-验收与发布) · [系统架构](../architecture/overview.md)

[Memory](workflow-memory.md) 持续记录可核验的开发反馈。RSI 的职责是判断一项具体变更能否进入稳定资产。入口是受信宿主的 `MemoryHost.open(policy).rsi`。它复用项目 SQLite、运行 CAS、LangGraph 和 [EvalGate](../../packages/experiment/src/gate.ts)。只有第一次访问 `project.rsi` 才会创建项目内的发布记录。普通运行不启动优化器、后台服务或额外模型调用。

**两种历史视图。** `rsi.timeline(target)` 在一次读事务中关联该角色的提案、验收回执、发布、回滚及撤销。只有所有者能看完整视图。相同目标、有效基线、开发证据和资产内容的已拒绝改动，换标题或留出计划也不能重送。严格计划在提案写入时即锁定该组合。两位所有者同时选择不同终测名单也只能预留一批。原样重放只返回同一个记录。换评测契约或原始节点会得到不同的目标。

`rsi.developmentHistory(scope, limit = 20)` 只投影有效、精确匹配主题的开发记录，最多 100 条。按任务、版本、候选和结果合并重复试验，保留相反结果。它不查终测、发布和回滚事件。工作流记录存储生成尝试、候选、节点及验证回执的引用，原始轨迹仍在各自运行中。汇总视图不能替代完整样本计数，统计检验仍应读取预先登记的全体试验。

| 时机 | 宿主操作 | 结果 |
|---|---|---|
| 开发验证完成 | `project.observe` 或内置工作流自动记录 | 下一次运行可见，本次快照不变 |
| 发现反复有效的做法 | `rsi.assess(scope, rule)` | 独立候选及其全部文档 ID，或未入选原因 |
| 拟议调整一份资产 | `rsi.propose(request)` | 固定开发证据、原始节点、当前版本、候选和所有留出对照 |
| 独立验收 | `rsi.review(proposalId, pairs)` | 拒绝或等待所有者审核，不能直接上线 |
| 确认使用 | `rsi.publish(reviewId, decision)` | 新版本摘要。宿主另行授权节点，工作流显式选用 |
| 发现回归 | `rsi.rollback(releaseId, decision)` | 生成指回上一份获批内容的新版本，保留审计历史 |

## 单假设和独立终测

注册工作流以宿主派生的 `target.contractDigest` 固定评测条件，在 `ValidationPlan` 和 `RsiRequest` 中同时给出 `hypothesis` 与 `split`。内置模板兼容已有调用，提供其中一项即启用两项校验。未启用时仍执行项目级输入去重和工作台派发预留，无法推断任务族。建议所有新计划启用完整契约。见[外部工作流端到端测试](../../packages/cli/tests/registered-memory.test.ts)与[跨会话恢复测试](../../packages/runtime/tests/rsi-study.test.ts)。

```ts
const hypothesis = {
  mechanism: '数值化会丢失库存编码前导零',
  evidence: [developmentDocumentId],
  prediction: '带前缀编码能逐字节还原',
  guard: '无前缀编码、日期和空字段保持原样',
  asset: { kind: 'skill', id: 'stock-text', references: ['references/identifier.md'] },
  coordination: '主文指明哪些字段调用引用规则。分别移除路由或规则后前导零用例均失败。'
} as const
const split = { development, selection, final }
project.rsi.registerSplit(split)
```

- **一项可证伪的变化。** 所有者给出原目标、允许调整的资产及引用、评测门禁和执行授权。假设引用 1–20 条有效开发证据，必须有机制、可检查的预测和保护条件。每份提案限定同一角色的一份 Prompt 或 Skill。引用路径必须逐一匹配，合并为该 Skill 的静态文本，一同发布与回滚。有引用时需说明联动依据。审批人核查预测和保护条件是否确实由固定门禁覆盖。复合机制可在开发侧做原版、仅主文、仅引用、完整变更四组消融。文字检查无法证明只有一个原因。
- **改动预算。** 严格模式对同一资产去掉两端共同字节后，删除和新增 UTF-8 字节合计最多 2048。分散编辑可能被保守多计。总文本上限仍为 64 KiB。修改初始资产时 SDK 传 `original` 作为内容摘要见证，工作台自动从登记资产读取。提案不保存这份副本。后续版本直接对比生效文本。候选不能替换节点权限、工具、流程图、门禁或计划。
- **样本分区。** 每行含规范化输入 `taskDigest`、原始谱系 `sourceDigest` 和稳定族名 `family`。每种摘要和每个族只属于一种用途。开发集包含本次证据的所有任务，选优集由所有者在终测前使用，单一候选可以显式填空数组。终测逐项对应 `cases` 的顺序。先调用 `registerSplit` 可在采样前登记用途，未预登记时在提案事务内登记。宿主保存原始数据、分组依据和备选次数，把方案版本写入 `revision`。冻结开发输入即登记 `taskDigest`，没有评测结果也不能转为选优或终测。升级时从原有快照回填已知任务。暂缺的 `sourceDigest` 可以补全，已知来源不能改写。没有来源的历史数据不能补推谱系。
- **一次派发。** CLI 冻结 Memory 时登记已见入口，即使没有反馈也不能再用作终测。提案事务统一预留所有终测任务。工作台使用 `rsi.runTrial(id, taskDigest, run, recover?)`，先持久化派发标记，后在锁外运行。崩溃后只读取已验证回执，或由受信 `recover` 从原检查点和归档读回同一次评测。无法核实则停用该计划。严格计划需有新开发证据或不同候选，另备未使用的独立样本。禁止在 `prepare` 或 `recover` 运行终测。复核后删除暂存回执，保留摘要、占用和既有评审。换标题、计划、版本、回滚或撤销都不归还样本。升级时已有提案的终测任务保守视作已派发。旧的未决提案需恢复原回执，不能盲重试。
- **适用边界。** 旧 SDK 可手动交付已有回执，严格计划须通过 `runTrial`。项目事务能约束框架的派发和验收，不能阻止受信宿主另起进程、错报谱系或把外部数据写进自由文本。一个独立样本只能证明流程可用。真实发布需据独立任务族、预先选定的最小收益和误差预算确定样本量，保持终测封存。终测不用于调参。

在 `rsi.timeline(target)` 的提案记录中，`progress` 按任务显示已预留、已领取但回执未知、已收回执或已审阅。旧版缺失记录标作未知。工作台只展示数量，不传递回执正文。已领取表示必须找回原始回执或停用该计划。计划的 `prepare` 只能准备隔离环境和输入检查点，任何评测派发必须在 `runTrial` 内执行。

## 仅用开发证据提出建议

先给原节点显式配置 `trajectory: 'development'`，由所有者在开发策略中批准采集与节点摘要。手动选择一条可回溯到归档的失败或成功事实，把其文档 ID 放在假设的第一位。注册工作流需要有 `trial`，内置 `compiler-opt.generate` 可用已提交的标准评测报告。只具备纠正记录、旧版会话摘要或缺少归档时，仍能人工提名，不能用它们拼接完整轨迹。

```ts
import { withCliArchive } from '@adf/cli';
import { evaluationNode } from '@adf/runtime/host';

const suggestion = await withCliArchive(ownerRun, archive =>
  project.rsi.suggest(
    { target, topics, original, hypothesis, candidate: draftChange },
    { archive, python: atifPython, propose: proposeOnce, review: suggestProbe },
  ), registeredWorkflows);
const change = suggestion.change;
const validationRoles = { ...roles, [target.role]: evaluationNode(target.node) };
```

- **调用边界。** 这是本地所有者接口。独立目录用 `withCliArchive`，登记工作区按原授权用 `withRunArchive`。传入已装官方 ATIF SDK 的 Python 绝对路径。调用方负责模型访问、数据出域授权、预算和超时。默认不联网。推荐先传一个普通 Agent 回调，一次产生一个 `AssetChange`。可省略草稿 `candidate`，此时给提案器的当前文本等于基线。也可以用限次的 GEPA 搜索实现同一回调。[集成测试](../../packages/cli/tests/registered-memory.test.ts)把同一份公开合成输入分别交给确定性提案器和离线 GEPA。基准适配器写私有调试记录，只在合成数据中复用，真实数据应禁用全文日志。
- **只读反思输入。** [关联逻辑](../../packages/runtime/src/host/rsi/reflection.ts)核对开发快照、角色、生成尝试、候选、实际消费关系、评测回执和结果。提案器只收到 `scope`、`hypothesis`、`asset`（摘要核对的原文、生效基线、当前草稿）、`trial`（完整 ATIF、候选和节点摘要、是否匹配当前基线、结构化评测）及最多 20 条有效开发记录。标准评测提供指标、失败类别和规格摘要，命令校验给出通过状态、退出码与回执摘要。转换失败即停止。没有选优或终测名单、发布判定、OTel、运行目录或归档句柄。ATIF 本身可能包含工具输出与敏感数据，只应交给获批的接收方，框架不把它拷入账本。
- **建议与验收分开。** 运行时只接收指定资产内的增量，沿用假设和字节预算。可选审查器只看假设与前后文本，返回 `null` 或 `{ concern, probe }`。格式错误和异常记为 `unavailable`。审查结果不参与计分。审查过后重读证据与基线，发生变化必须重做。建议本身不预留样本、不发布。所有者独立选优后把锁定的 `change` 交给原验证计划，照常人工审核、发布和回滚。
- **验证不采集轨迹。** `evaluationNode` 只去掉开发采集声明，`preview.variants` 和 `variants()` 绑定相同的无采集节点。注册工作流把上例 `validationRoles` 传给 `prepareLocalTrials`，内置编译验证模板也必须省略采集字段。评测授权和发布后的实际开发节点授权分别核对，二者摘要可能不同。验证侧依旧拒绝开启采集的节点。

## 离线同请求影子对照

`@adf/cli` 的 `prepareShadowReplay` 只做选优前的诊断。使用与 [工作台](#工作台中的对照与发布) 相同的 `ValidationPlan`，按 `split.selection` 的登记顺序提供输入和决策前的外部响应快照。首版支持 UTF-8 文本或规范化的 JSON 文本，输入字节的 SHA-256 必须等于 `taskDigest`。把采样规则、回放实现、评分函数、设备条件与版本纳入所有者的 `plan.revision`。接口不调用计划中的终测准备函数。

```ts
import { prepareShadowReplay } from '@adf/cli';

const replay = await prepareShadowReplay(project.rsi, blobs, plan, {
  requests, // 每行含 input、external、未镜像时实测或模拟的 soloMs
  deadlineMs: 100,
  mode: { kind: 'fixed', baseline, memory: readOnlySnapshots },
}, { decide, grade });
const result = await replay.run();
```

1. **先登记再回放。** 准备时复用项目分区登记，在本地 CAS 按顺序保存请求摘要、任务族、外部响应摘要、时限、版本和对照顺序。所有者在运行前记下 `replay.id`，进程中断仍有原始分母。每个句柄只运行一次。重建句柄可重放同一选优窗口，多次重放不能算新增证据。输入与外部快照内容由所有者保存在受控目录。
2. **隔离读写。** 固定资产时 A、镜像 A 和 B 都基于同一只读 `MemoryRun`，每次重置召回额度。A 用 `baseline`，B 用 `plan.change`。学习对照时两侧都用 `plan.change`，改传 `mode: { kind: 'learning', target, topics, seed, baseline, proposed }`，最后两项为学习策略摘要。`seed` 是已批准的 `{summary, fact}` 序列。从同一份种子建立两个私有临时 Memory 项目，均无外部提供方，首个决策前检查快照摘要。双方完成本次决策与评分后，分别调用 `learn(policyDigest, event)`，把返回的可选经验只写入本侧。镜像不写回。不完整请求两侧都不学习。结束时清理两个目录。
3. **记录损失和干扰。** 同一设备上按任务族交替镜像 A→A→B 与 B→A→镜像 A，奇数族多出的首位也轮换。A/A 输出或判定不一致，或两次 A 与独跑参考耗时的最大比值大于 1.05 时停止。未发出的请求仍计入分母。超时、缺失、无效输出或异常都不能通过删除样本补齐。任何未完成的窗口均不排名。
4. **只建议复核。** 先按同请求计算通过与否的差值，再按族等权平均。示例默认要求平均提升至少 5 个百分点、没有退化的族或关键失败，各族配对耗时几何平均比不超过 1.10。仅返回 `inspect`、`reject`、`incomplete` 或 `interference`。合格也需锁定候选，使用独立终测并人工发布。单族、少量样本和重复比较不能证明统计显著性。

这是受信宿主的同步、纯数据回放。`decide` 只收本次数据、资产和只读召回会话，只允许返回 `{output, ms}` 或缺失。`grade` 使用固定预期给出 `{passed, critical?}`。`ms` 是回放记录的时长，没有在线计时或抢占。接口没有提交、发消息或调用外部工具的通道，不能沙箱化任意 JS 闭包。不得传入不受信代码、真实服务或有副作用的回调。真实资源争用与灰度效果需要另行验证。见[配对回放反例](../../packages/cli/tests/shadow-replay.test.ts)和[外部工作流贯通测试](../../packages/cli/tests/registered-memory.test.ts)。

## 工作台中的对照与发布

工作区使用 `--allow-memory --allow-rsi` 可查看「经验与改进」中的验证计划、开发依据、文本差异、结论、历史版本及撤销记录。两项权限都开启才会返回资产文本。正文按需读取。页面显示留出对照的通过组数和规则，不显示留出任务、报告、调用详情或原始样本。模型归纳只能提供思路。

受信宿主可用 `@adf/cli` 的 `serveWorkbench(args, submitter?, plans?)` 登记 `ValidationPlan[]`。启动命令中的授权互相独立。

- `--allow-validate` 仅启动登记过的对照。每项计划声明 `profile`、`role`、`revision`、`basis`、`summary`、`change` 和有序的 `cases`。每例固定 `taskDigest` 和数值 `gate`。使用可信代码时在计划上登记 `rule`，每例的 `gate` 只填 `evalSpecDigest`。宿主用 `revision` 绑定环境、准备代码、预算及样本版本。
- `prepare({target, planId, rule, check})` 只在显式提交验证后调用，返回有序的 `trials` 及可选的 `close`。每项是 `{holdout, run(reader, proposalId)}`，可以直接用 `prepareCompilerHoldout`。准备函数须以 `planId` 复用原目录、只读快照、受信执行器、检查点和回执，在每次实际派发前执行 `check()` 并核验自己的执行授权。若准备本身抛错，由准备函数释放资源。传给试验的 `reader` 只解析这次提案的两个版本。不得向开发 Memory 写入留出内容。
- `--allow-publish` 允许人工确认指定审核、回滚、永久撤销。使用代码门禁的发布须登记相同版本的规则。工作台取本机所有者身份并要求填写原因。发布通过不会扩大运行授权。新版本可在「版本」中复制完整标识。撤销当前稳定版本必须额外确认阻止后续跟随启动。

`rsi.preview(requestWithoutHoldouts, cases?)` 在现有项目上读取候选与精确开发证据，不执行评测或创建提案。工作台传入 `cases` 中的 `taskDigest` 和 `gate.evalSpecDigest`，准备样本前先排除有开发记录的输入和评测规格。命中返回 `eligible: false` 与 `reason: 'overlap'`。提案、复核和发布时仍会独立检查。工作台将其令牌与当前登记、规则、样本和版本绑定。准备完成后，按顺序核对各例输入和门禁，再用 `rsi.propose(request, {preview, planId})` 固定提案。原有单参数接口不变。同一目标的验证互斥，重复提交已完成的计划直接读取原结论。未完成的验证只能在原条件下读取已有回执，尚未派发的样本可照原计划继续。工作台只给 `recover(proposalId, reader)` 传入原提案标识和受限的版本读取接口。内置编译计划只读双方终态检查点和报告，缺少一侧就停止。开启开发轨迹时 `prepareCompilerHoldout` 通过 `developmentNode` 定位原目标，验证节点须与去掉采集声明后的目标完全一致。候选、基线或开发证据发生变化时须重新核对，不允许用原计划替换评测样本。浏览器仅能选择服务端计划，不能传入脚本、成绩、通过结论或文件路径。

### 为工作流登记本机对照

`@adf/cli` 的 `prepareLocalTrials(controls, prepare)` 可直接作为计划准备函数的返回值。它集中处理标准隔离、受信执行器、项目私有目录、持久化图和回执、共同的只读 Memory 快照及资源关闭。验证计划仍由所有者安装。浏览器没有设置这些参数的接口。

- `controls` 对注册图传入 `contractDigest: target.contractDigest`，其余使用工作台传入的 `planId`、计划修订 `revision`、受信的 `policy` 和 `runners`、工作流名 `workflow`、角色节点 `roles` 及允许自主执行的角色 `autonomous`。回调 `check()` 须检查原登记和已冻结工具，准备前和每次派发前调用。没有在策略中授权的实际节点不能执行。
- `prepare(session)` 返回已登记顺序的试验。用 `session()` 准备共同起点，`session(key)` 在同一目录按稳定操作键取得独立的图线程和受信执行端口。工作流负责选择哪些状态可用于两侧，恢复时必须先读取已有状态。试验完成或出错后工作台调用返回对象的 `close()`。
- 注册图的单候选命令检查可用 `RoundReader.commandEvaluation(producer, port, verification, run)`。传入两个原始 WorkerStep 和只读验证会话，核对角色、节点、输入指针、Memory、清单、命令退出码与回执。宿主另从冻结计划附加 `sourceCheckpoint` 和 `experimentDigest`。
- [Bug 修复接入测试](../../packages/cli/tests/repair-rsi.test.ts)从同一个诊断检查点建立两条单轮试验，各自停在原生图的诊断确认步骤。测试代码核对固定诊断后作出决定。实际部署由所有者负责该审核，不会因启动验证而自动同意诊断。
- 对标准单轮 `bug-triage.fix`，`new RoundReader(run.runId, run.worker, run.receipts, run.blobs).repairEvaluation(snapshot.values, nodes, run)` 核对只读快照、补丁产物、复现输入、诊断、运行清单和生成与验证节点的已完成回执。此接口用于没有额外输入端口的固定对照。门禁的 `evalSpecDigest` 使用 `computeCanonicalDigest(nodes.verify)`，`variantDigest` 取实际修复节点。验证退出码 0 为通过，1 为正确性失败，其余或缺失不生成可比较证据。报告从原始回执重建，`metrics` 为空。此接口不能代替诊断审核，不能从普通开发记录提取留出证据。

### 使用本机编译验证器

`@adf/cli` 的 `compilerValidation(options)` 返回 `{plan, describe}`，见[可运行示例](../../examples/autonomous-runs/validation.mjs)。所有者传入 `registry`、`profile`、独立的 `policyPath`，以及代码版本摘要、开发证据规则、变更说明、变更内容和 `holdouts`。每条留出项用 `config` 指向一份固定输入的编译模板，声明 `gateId`、`minImprovement` 和可选的指标限制 `limits`。方向与指标由该模板评测器给出。各模板必须使用同一生成节点、不同输入、单轮预算，不得指定发布版本或提前结束阈值。注册项目及 Memory 配置必须一致。

新计划在 `compilerValidation` 选项中同时传入 `hypothesis` 和 `split`。`describe()` 与工作台使用登记资产中的同一份原文，核对引用、预算和终测清单。原开发模板可请求轨迹，留出模板使用同一生成节点但必须去掉 `trajectory`。

1. `describe()` 在证据符合条件时，根据 `rsi.preview` 返回的两侧节点摘要 `variants` 列出所需的 `trustedExecution` 和 `trustedEvaluators`。它不会写入授权。所有者核对模板、程序和两侧节点后写入验证策略，再用最终策略重新创建 `plan` 登记到工作台。
2. 每项计划绑定模板、输入、工具、评测条件、授权和代码版本。执行时在项目私有目录的 `validation/<planId>` 冻结一次 Memory，用只读副本准备所有组。复用原图、标准隔离、回执和检查点。留出运行不出现在开发工作区。准备前和每次派发前重查模板及工具，变动则停止。
3. 新审核的 `impact` 只汇总两侧的硬验证通过数。数值门禁另列双方硬验证通过且有目标读数的改善、持平和退化组数。相对改善按优化方向取差值除以基线绝对值，等权平均，排除零基线和无法有限表示的比值，注明可计算组数。验收仍逐组按原单位和阈值判定。代码规则对整组给出结论，不推算单组通过率。无汇总的旧记录按原标识重放。

## 哪些证据可以提名

`compiler-opt.generate` 使用[受信 verifier 标出的实现特征](workflow-memory.md#关联实现策略与评测结果)。相同项目、工作流、角色及完整主题集合下，所有含指定策略的有效记录一起参与。硬门禁失败、缺失测量、同一候选混用不同任务、同一任务混用评测规格、混合多个标签、重复报告或尝试都会阻止提名。按项目内的 `(runId, attemptId)` 识别尝试。不同运行目录可以使用相同的工作流运行名，跨运行复用同一报告摘要仍会被拒绝。重复生成相同实现只算一个候选，全部测量都影响判断。每次测量必须严格优于 `trialThreshold`，每个候选的中位数必须达到 `medianThreshold`。两个阈值使用原指标单位，按 `direction` 判定。

`assessStrategy(scope, exported, roster)` 也可离线重放。带预登记名单时逐项核对运行、任务、评测、候选、生成信封一致性和精确试次数，缺样本即拒绝。见[历史对照](../../benchmarks/memory-hindsight/README.md#稳定资产验收)。普通观察记录无法证明缺失的失败样本或策略因果性。需要这种保证时，宿主应先核验完整名单和原始回执。

对于 `bug-triage` 等没有策略指标的工作流，所有者可显式选择 `basis: 'observations'`，提出待验证假设。绑定同一范围的全部有效开发事实和纠正，要求每条都有 `taskDigest`，不宣称策略有效。两条路径都不把 Hindsight 建议当作测量值，也不会把记忆正文自动拼成 Prompt。候选文本由宿主提供，可来自人工撰写或受控优化器。

## 编译优化的最小接入

下例展示嵌入式宿主的调用顺序。阈值为示例。宿主先准备独立的留出输入、固定的评测器与工具环境、受信 `WorkflowWorker`、运行 CAS 和持久化检查点。完整可执行示例见[隔离集成测试](../../packages/cli/tests/workflow-rsi.test.ts)。

```ts
import { evaluationNode, MemoryHost, prepareCompilerHoldout } from '@adf/runtime/host';

const project = MemoryHost.open(owner.memory);
try {
  const { rsi } = project;
  const scope = { workflow: 'compiler-opt', role: 'generate', topics: ['arm64', 'histogram'] };
  const rule = {
    strategy: 'multi-bank-counters', metric: 'speedup', direction: 'maximize' as const,
    trialThreshold: 1, medianThreshold: 1.1, minTasks: 4, minCandidatesPerTask: 2, minTrials: 3,
  };
  const result = rsi.assess(scope, rule);
  if (result.eligible) {
    rsi.registerSplit(split); // 宿主事前准备，终测只包含下方 source
    const test = await prepareCompilerHoldout({
      worker, blobs, checkpointer, developmentNode: nodes.generate,
      nodes: { ...nodes, generate: evaluationNode(nodes.generate) },
      source, controlsDigest, memory: readOnlyMemory,
      gate: {
        gateId: 'hot-histogram', evalSpecDigest, objectiveMetric: 'speedup',
        direction: 'maximize', minImprovement: 0.05,
      },
    });
    const draft = rsi.propose({
      target: { workflow: scope.workflow, role: scope.role, node: nodes.generate },
      topics: scope.topics, basis: rule, summary: '仅在长序列和热点桶场景提示分组计数',
      hypothesis: {
        mechanism: '多个计数器分担热点冲突',
        prediction: '长序列热点输入的加速比改善至少 0.05',
        guard: '所有正确性用例均通过',
        evidence: [result.support[0]!.documentIds[0]!],
        asset: { kind: 'skill', id: 'hot-histogram' },
      },
      split,
      change: { kind: 'skill', id: 'hot-histogram', text: reviewedSkillMarkdown },
      holdouts: [test.holdout],
    });
    const pair = await rsi.runTrial(draft.id, test.holdout.taskDigest, () => test.run(rsi, draft.id));
    const review = rsi.review(draft.id, [pair]);
    console.log(review.id, review.verdict);
  }
} finally {
  project.close();
}
```

- `target.node` 始终传入原始开发节点。例中的 Skill 是新增资产，替换已有文本时另传 `original`。一次只变更一份静态 Skill 或 `{kind: 'prompt', text}` 对应的完整节点 Prompt。Skill 的 `text` 为 `SKILL.md`，可附加 `references: { 'references/limits.md': checkedText }`。宿主显式传入文本，框架按相对名排序后以 Markdown 小节附在正文末尾，一起计算摘要、评测和审批，总计上限 64 KiB。已存在的 Skill 保留位置和模式，新增 Skill 按 `required` 注入。不会读取任意路径、安装脚本、开放工具或改写全局系统提示词。
- `controlsDigest` 由宿主绑定策略、工具链、可执行文件、资源条件和试次。辅助函数再固定节点、输入、评测与共享快照，调用原有编译图完成准备。配置动态 Memory 时两侧必须使用同一份只读 `MemoryRun`，未配置时省略 `memory`。保存并恢复同一检查点、运行 CAS、回执与审批记录。重复读取完成的对照不会重新派发。
- 留出任务摘要和 EvalSpec 必须与开发记录分离，包括未命中策略标签、已撤回和已纠正的记录。对于早期 v1 自动反馈，固定事实后缀中的 EvalSpec 仅用于排除重叠，不参与策略提名。宿主负责防止同源样本伪装成不同输入，以及将留出任务误标为开发数据。所有计划在生成前冻结。默认数值门禁可增加多组对照与防退化任务，至少一组要求正向提升。默认要求两侧硬门禁通过、逐组指标和限制都达标。一次有效拒绝不能改交另一组报告。
- 自定义工作流使用 `rsi.variants(target, draft.id)` 取得受控的 `baseline`、`proposed` 及 `tests`。宿主负责把 `texts` 写入 CAS，对实际节点独立授权，核对真实回执与实验身份，按计划顺序提交 `HoldoutPair[]`。框架复核报告、血缘、检查点绑定和门禁。仅凭两份自报分数无法完成验收。嵌入方是信任边界，不接收来自 Agent 的任意实验臂或发布请求。

## 由工作流定义验收规则

原有数值路径保留版本和判定语义。工作流也可在受信 TypeScript 宿主登记一个确定性的同步规则。下面的示例要求至少一项原本失败的修复变为通过。两侧验证报告可以使用空的 `metrics`。真实修复需由宿主把受信验证器的退出状态、产物与执行回执绑定到报告。

```ts
const registered = rsi.registerRule(target, {
  id: 'more-repairs',
  revision: trustedModuleDigest,
  allowFailedBaseline: true,
  evaluate(pairs) {
    return pairs.some(({baseline, proposed}) => !baseline.passed && proposed.passed)
      ? { decision: 'accept', reason: 'more_repaired' }
      : { decision: 'reject', reason: 'no_improvement' };
  },
});
const holdouts = roster.map(({evalSpecDigest, ...item}) => ({
  ...item, gate: {...registered, evalSpecDigest},
}));
```

- `revision` 由宿主绑定模块、依赖和固定配置的完整摘要。登记摘要还覆盖目标、函数源码、名称、是否允许基线失败和 `requiredMetrics`。规则需无副作用，不得依赖可变闭包。提案、评审与发布进程分别登记相同代码。变更后不能沿用旧评审。客户端不能提供脚本、规则函数或通过结论。
- 同一提案使用一种门禁。规则覆盖整份预登记名单。共用 `freezeComparison` 核验双方绑定、评测器、Memory、候选与报告归属，RSI 另核对检查点、覆盖范围和重复证据。规则只收到冻结的两侧 `passed` 和已核验的 `metrics`，看不到原文、日志或报告。不能借助规则绕过硬约束。
- 提案侧必须全部通过硬验证。默认要求基线同样通过。显式设置 `allowFailedBaseline` 仅允许验证器确认的 `correctness_failed` 基线，超时、中止和缺少证据仍然阻断。可声明 `requiredMetrics`，逐对核对双方指标是否完整。规则使用静态小写原因码。报错、异步返回或非法结论记为拒绝，不能人工覆盖。规则在项目写事务外执行，提交前重新核对当前基线、规则身份及全部开发来源。

## 发布、固定和撤销

`rsi.history(target)` 查询记录，`rsi.inspect(id)` 按摘要读回提案、评审或发布。通过提案的 `documentIds` 使用 `project.inspect(id)` 追溯开发来源。评审保留对照、报告引用、尝试和判定，原始留出报告留在评测宿主，禁止交给提案生成或反思。

仅在宿主验证所有者身份并获得对该评审的明确批准后，调用 `rsi.publish(reviewId, {owner, reason})`。这两个字段用于审计，身份认证由宿主负责。发布在同一写事务中核对当前版本、开发证据和留出隔离。提案记录的 `documentIds` 与 `evidenceDigest` 在评审期间保持不变。

- 量化策略允许新增支持性测量。原始文档必须全部有效，包含新测量在内的完整集合仍须满足原规则。即使新结果足以单独通过，也不能替代已纠正或撤回的原始证据。
- `basis: 'observations'` 没有可区分正反例的量化规则，要求同范围证据集合保持不变。
- 原版本已被并行更新或留出样本进入了开发记录时，旧提案失效。评审不通过时保留已有版本。发布后发生的负面反馈可触发人工复核，不能悄悄修改既有版本。

提名和计算摘要使用只读快照，写入提案前再次核对发布版本和全部来源。大型项目应在独立的宿主进程中离线提名，避免同步扫描历史占用工作流线程。提案和复核开销随匹配记录数增长，日常运行无需触发提名。

## 稳定指向与历史版本

[Workflow Host](workflow-host.md#选用已发布的-prompt-和-skill) 支持跟随稳定版和固定历史版本。SDK 用 `rsi.select(target, 'stable')` 或 `rsi.select(target, {version: release.id})` 获得固定的 `releaseId`、`node` 和 `texts`。多个角色通过 `selectAll([{target,selector}, ...])` 在一个读事务中解析。原有 `resolve(target, releaseId)` 和裸摘要仍要求当前稳定指向相同。禁止把提案或其他目标的发布当成版本使用。新版本仅改变本目标的文本资产，宿主仍需对最终节点核准执行授权。

- 通过 `rsi.rollback(head.id, {owner, reason})` 恢复上一份未撤销的版本，必要时恢复原始节点。回滚产生一条新记录，历史版本依然可以显式选用。
- 通过 `rsi.revoke(release.id, {owner, reason})` 永久撤销一个已批准版本，同时使指向同一批准版本的回滚别名失效。其他独立批准的版本不受影响。若撤销对象当前仍为稳定版本，建议先回滚。要直接阻止跟随启动，必须在第三个参数明确传入当前稳定指向的完整摘要。阻止期间不能沿用基于该版本的评审发布，可通过回滚恢复。
- 同一版本、操作和审批理由可重放。已有运行从自己的清单和 CAS 恢复，撤销和回滚不改写已开始的运行。需要立即停止时取消受影响的运行。备份、恢复和权限沿用[项目库约定](workflow-memory.md#单机运行与恢复)。
