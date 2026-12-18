# ADF Repository Engineering Guide

本仓库是 **ADF（Agent Driver Framework）** 的 monorepo。所有人类开发者与 AI 编码代理在改动代码前均须遵守以下约束：

## 1. 核心架构基准
- 当前架构：`docs/architecture/overview.md`
- 本机入口兼容约束：`docs/design/workflow-host.md#workflow-host-cli`
- 旧 Driver、IR 和旧协议的历史设计仅用于归档复现，不是当前规格：`docs/engineering/legacy-archive.md`
- 编码与可读性规范：`docs/engineering/coding-standards.md`

## 2. 铁律
- **`packages/kernel` 零外部运行时依赖**：`dependencies` 必须为 `{}`；`packages/kernel/src/` 内严禁 `node:*` 导入、`Date.now()`、`Math.random()` 或全局 `crypto`。
- **代码可读性第一**：禁止代码压缩/高尔夫风格，禁止使用晦涩单字母变量指代核心领域对象（统一使用 `facts`、`graph`、`node`、`activation`、`attempt`、`loop`、`frame`、`port`、`spec` 等清晰命名），每行单语句，拆分长函数。
- **行为与规格对齐**：修改公开契约或状态机规则时必须同步更新对应规格文档与回归测试。

## 新增工作流

- 用 LangGraph `StateGraph` 作为新工作流的单一流程定义和执行入口。不要为同一条新流程维护第二份 YAML 或 IR，也不要增加第二个调度器。
- 凡是实际启动任务的节点，复用受信执行器和 ADF 的回执及产物契约。普通运行不要求填写 A/B 参数；受控实验才锁定基线、可改范围、评测与验收条件。
- 保持 YAML 语法及当前格式内的检查点、运行路径与幂等语义稳定。Workflow Host 使用 `adf.workflow-manifest/v1` 和独立版本的回执库。旧格式拒绝加载，禁止自动转换、覆盖或在旧目录重新派发。旧 Driver 与 IR 仅在固定归档中复现。不能用动态派发的图并发参数代替设备队列配额。本分支的 LangGraph JS 1.8.1 在 `maxConcurrency: 1` 下可能漏跑 `Send`；未验证修复前拒绝该组合。

- OTel 只记录可观测信号，不参与执行、恢复或验收。完整开发证据保留在宿主持久存储中；留出证据不送入反思。

## 3. 提交前必须通过的检查命令
```bash
pnpm check        # Biome format check + lint
pnpm typecheck    # 严格 TypeScript 类型检查（含测试与夹具）
pnpm build        # 编译产物构建
pnpm isolation    # 真实 Agent / Candidate 隔离能力预检
pnpm test         # 完整安全门禁 + 全量 Vitest 确定性与回归测试
```


## 4. 跨平台开发门禁
- 详细配置、测试分层与支持状态见 `docs/engineering/linux-compatibility.md`。
- 受限 Linux 可执行 `pnpm test:portable`，但必须明确报告未执行的 OS 系统用例；它不替代完整 `pnpm test`。
- Linux Candidate 使用 `pnpm test:candidate` 在同时具备 rootless Bubblewrap、Landlock ABI ≥ 3 的宿主验证；不得使用生产代码中的隔离绕过或无操作后端。
- 新增真实系统依赖的测试标记为 `[os-agent]` 或 `[os-candidate]`；纯业务流程不得无理由依赖平台。
- 工具链、临时目录与平台差异集中管理，禁止在可移植生产代码、测试或 Benchmark 中硬编码个人安装绝对路径。
- 测试专用 synthetic host 只注册确定性 fixture 数据，使用明显的非 OS 证据标识，不执行 Agent / Candidate / verifier 脚本；生产配置和 RPC 不得选择该夹具。原系统安全断言仍由完整门禁执行。
- Linux Agent 真实后端为 Bubblewrap；Candidate 为 Bubblewrap + Landlock；任何一层能力预检失败均拒绝。详细宿主条件、原生验收和历史测试矩阵见 `docs/engineering/linux-isolation-acceptance.md`。
- 上述隔离约定适用于 `standard` 部署与全部验收路径，其中包括不属于任何后端的 `none`。宿主确实无法提供真实隔离时，唯一允许的例外是由 owner 签署
  `consent.json` 后选择的 `unisolated` 部署（见 `docs/engineering/unisolated-deployment.md`）：它是独立部署，不是 `standard` 的降级后端，
  不得冒充或替代 `bubblewrap` / `seatbelt` / `bubblewrap-landlock`，不得作为任何隔离验收证据，也不得与隔离基线比较。
  该部署必须保持可审计：能力预检如实报告 unavailable、`initialize` 与每个 Envelope 标注 `none` 与 `isolationLimits`、同意绑定风险文案与宿主指纹。
  不得把它实现为环境变量开关、自动回退或对既有预检的放宽；`pnpm test` / `pnpm test:candidate` 在无隔离能力的宿主上必须继续失败。
