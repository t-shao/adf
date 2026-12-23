# ADF · Agent Driver Framework

ADF 是基于 LangGraph JS 的本机 Agent 执行与评测框架。它让你把工具调用组织成可审批、可恢复的流程，并用可复核的测量结果选择候选。

让 Agent 优化代码时，团队要做两个判断。**这次交付哪份代码？** 工作流按正确性和实测性能选优。**下次还要沿用这种方法吗？** 项目可以把验证结果留给后续运行参考，再用独立对照决定是否发布新的 Prompt 或 Skill。

[阅读架构设计与完整案例](docs/architecture/overview.md) · [场景速查](docs/architecture/scenarios.md) · [快速上手](#快速上手) · [本机审批示例](docs/design/quickstart.md) · [Python 客户端](clients/README.md) · [开发验证](#开发验证)

## 分层组件架构

![ADF 系统分层图。左侧是一次工作流的控制与执行路径，右侧是跨运行的经验积累和资产验收，底部是共享数据、协议、插件与实验契约。](docs/architecture/adf-system.svg)

左侧是单次运行。宿主决定哪些操作获准执行，LangGraph 决定下一步，后端监管进程并保存回执。右侧是可选的项目服务。Memory 让后续运行按需读取经验，RSI 通过独立对照验收新资产。

[放大分层图](docs/architecture/adf-system.svg) · [六个包的依赖关系](docs/architecture/implementation.md#模块依赖) · [源码入口](docs/architecture/implementation.md#代码导航)

| 场景图 | 从图中了解 |
|---|---|
| [正常运行](docs/architecture/scenarios.md#正常运行) | 一次提交如何生成候选、评测并返回结果 |
| [工作流调试](docs/architecture/scenarios.md#工作流调试) | 如何区分等待审批、执行中断和取消待确认 |
| [经验积累](docs/architecture/scenarios.md#经验积累) | 一次运行的验证结果如何进入下一次运行的 Recall 目录 |
| [RSI 验收与发布](docs/architecture/scenarios.md#rsi-验收与发布) | 如何对照两个版本，决定是否发布 Prompt 或 Skill |

## 选择入口

| 我想做什么 | 从这里开始 | 运行方式 |
|---|---|---|
| 不用模型账号，跑通一次导入和验证 | [工单导入](#快速上手) | 仓库自带的独立示例，输出 `report.json` |
| 审核诊断后再修复，或迭代优化代码 | [本机 Workflow Host](docs/design/workflow-host.md) | `bug-triage` 或 `compiler-opt` 模板，支持 CLI、stdio 和本机 Inspector |
| 编写新流程，或在自己的宿主内执行 | [StateGraph 示例](benchmarks/workflow-ticket-import/langgraph/workflow.mjs) · [宿主 API](packages/runtime/src/host/index.ts) | JS/TS 定义图，宿主负责授权、审批和持久化 |
| 用历史结果改进后续运行 | [Memory 与 Recall](docs/design/workflow-memory.md) · [RSI 资产发布](docs/design/workflow-rsi.md) | 按角色冻结经验，或由受信宿主验收、发布 Prompt 和 Skill |

## 快速上手

在 Linux 或 macOS 的仓库根目录操作。推荐使用 [CI](.github/workflows/compatibility.yml) 的 Node.js 24.22.3 和 [package.json](package.json) 指定的 pnpm。还需匹配的 Node 头文件、C++17 编译器和 Python 3。Linux 原生构建需要 Landlock 开发头文件。工具链路径和受限环境配置见[平台指南](docs/engineering/linux-compatibility.md#开发工具链)。

```bash
pnpm install --frozen-lockfile
pnpm build

# 工单示例有独立的 npm 锁文件
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
state="$(mktemp -d)/state"
node packages/cli/dist/bin.js run ticket-import --data-dir "$state"
```

默认样例交付 A、B 两条工单，隔离另外两条。终端和 `$state/report.json` 应显示 `hardGatePassed: true`、`delivered_count: 2` 和 `quarantined_count: 2`。用同一个目录续跑或复核已完成的报告。

```bash
node packages/cli/dist/bin.js run ticket-import --data-dir "$state" --resume
```

如果首次使用了 `--parallel-validation`，恢复时也要带上它。若准备检查点尚未提交，换新目录重新运行这个离线样例。更多用法见[并行验证与策略对照](benchmarks/workflow-ticket-import/langgraph/README.md)。

**要体验审批和 Inspector，请换用[本机审批示例](docs/design/quickstart.md)。** 工单脚本有自己的状态格式，不能把它的目录传给模板的 `status`、`resume` 或 `web`。

## 本机运行边界

Workflow Host 只接受 `standard` 部署，模板运行模式为 `debug`。普通 Shell 执行宿主审核的命令，具有宿主权限。Codex 需要显式绑定程序、授权节点并逐次审批。AGY 尚未开放。Agent 和受管评测中的 Candidate 分别检查 OS 隔离能力，缺失时拒绝对应执行。

新运行使用**尚不存在的私有目录**，后续操作保持同一目录、策略文件内容和程序绑定。Inspector 只监听回环地址，默认只读。旧 Driver、IR、旧协议和旧状态的复现见[固定归档](docs/engineering/legacy-archive.md)，当前入口不自动迁移。

## 开发验证

构建后执行以下检查。完整测试及编译类基准还需要 Clang 等[系统工具](docs/engineering/linux-compatibility.md)。

```bash
pnpm check
pnpm typecheck
pnpm isolation       # 查看 Agent 和 Candidate 各自的可用性
pnpm test            # 强制两项能力通过后运行完整测试
```

受限 Linux 可运行 `pnpm test:portable`，它排除 `[os-agent]` 和 `[os-candidate]` 用例，不能证明真实隔离。参见[云环境配置](docs/engineering/cloud-environment.md)和[隔离验收](docs/engineering/linux-isolation-acceptance.md)。

### 继续阅读

- [代码与扩展点](docs/architecture/implementation.md#代码导航) · [编码规范](docs/engineering/coding-standards.md) · [目标驱动规划（尚未开放）](docs/architecture/implementation.md#goal-与-hyperagent)
- [OTel 时间线](docs/engineering/tracing.md) · [编译器 GEPA 基准](benchmarks/gepa-compiler-prompt/README.md) · [Memory 与 Hindsight 实验](benchmarks/memory-hindsight/README.md)
