# ADF 原生工作流架构

本文说明当前 LangGraph 路径。旧 Driver、IR、RPC 和检查点只用于[归档复现](../engineering/legacy-archive.md)。

```mermaid
flowchart LR
    Entry["CLI / 本机 Web Inspector / Python stdio"] --> Owner["ADF 本机入口与宿主策略"]
    Owner --> Graph["LangGraph JS：StateGraph / 调度 / 检查点"]
    Graph --> Execution["ADF：受信插件 / 隔离执行 / 回执"]
    Execution --> Evidence["ADF：产物 / 开发证据 / 评测报告"]
    Evidence --> Gate["EvalGate：冻结评测下的独立对照"]
    Evidence -->|"开发证据，不含留出集"| GEPA["外部优化器：GEPA"]
    GEPA -->|"提议新的 Prompt"| Owner
    Graph -.-> OTEL["可选 OTel：计时 / 关联 / 状态"]
    Execution -.-> OTEL
    GEPA -.-> OTEL
    Gate -.-> OTEL
```

## 谁负责什么

- **LangGraph JS** 是唯一推进图的引擎，负责定义、编译、路由、并行汇合和检查点。新流程直接写 `StateGraph`。原生模板的 YAML 只提供参数，不是第二份流程定义。
- **ADF 执行与证据** 负责拒绝未经宿主授权的节点、编译执行信封、调用受信执行器，以及保存任务回执与产物。图检查点不能当作外部任务回执。远程设备队列必须能找回已接单任务；没有回执时不能假定重跑安全。
- **ADF 独立验收** 固定基线、可改范围和评测口径，再通过 EvalGate 给出可比性与采纳结论。普通工作流不需要实验配置。当前编译器基准支持固定准备前缀后比较 Prompt，不承诺任意历史图或旧检查点可分叉。
- **GEPA** 是外部提案器。它不运行 ADF 的生产审批，也不决定是否发布。现有基准演示独立留出评测；完整开发记录的反思对照是单独的验证，不表示仓库默认已将整条会话注入 GEPA。
- **OpenTelemetry** 是可选观测出口，不推进图、不决定通过与否、不作为恢复凭证。开发会话与评测证据仍由 ADF 保存，不以采样后的 trace 替代。详见[OTel 使用及字段说明](../engineering/native-tracing.md)。

## 适用范围

本机入口、已有模板和宿主策略见[本机原生 CLI](../design/native-workflow-migration.md#local-owner-cli)。服务端多用户部署、任意远程图执行、AGY 和旧协议不属于当前原生入口。运行器按宿主能力执行 fail-closed 隔离，详见[隔离要求](../engineering/linux-compatibility.md)。
