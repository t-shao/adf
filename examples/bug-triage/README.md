# Bug Triage 独立工作流样例

[外部工作流接入指南](../../docs/guides/external-workflows.md) · [本机审批示例](../../docs/design/quickstart.md)

本目录将缺陷修复工作流（`reproduce → diagnose → review（人工审批）→ fix ↔ verify`）作为独立的 `RegisteredWorkflow` 样例提供，不内置于 `@adf/runtime` 或 `@adf/cli` 核心包中。

## 文件说明

- [workflow.mjs](workflow.mjs)：`bugTriageWorkflow`（`id: 'bug-triage'`、`revision: 'v1'`），封装参数校验、节点绑定、`StateGraph` 编排、审批附件（`approval.artifact`）、轮次证据与终态双角色 Memory 反馈（`fix` 与上游 `diagnose`）。
- [graph.mjs](graph.mjs) / [operations.mjs](operations.mjs)：原生 LangGraph 状态图与受管操作封装。
- [host.mjs](host.mjs)：独立宿主 CLI / 工作台 / stdio 入口，通过 `executeCli(args, { workflows: [bugTriageWorkflow] })` 注册本样例。

## 配置格式

所有业务配置均放在标准注册 YAML 的 `parameters` 下：

```yaml
template: bug-triage
revision: v1
budget:
  maxIterations: 2
input:
  text: "bad"
parameters:
  reproduce:
    executable: /usr/bin/python3
    args: ["-c", "...", "{{input.source}}", "{{output.reproduction}}"]
  diagnose:
    runner: shell-exec
    command:
      executable: /usr/bin/python3
      args: ["-c", "...", "{{input.reproduction}}", "{{output.diagnosis}}"]
  fix:
    runner: shell-exec
    command:
      executable: /usr/bin/python3
      args: ["-c", "...", "{{output.candidate}}"]
  verify:
    executable: /usr/bin/python3
    args: ["-c", "...", "{{input.candidate}}"]
```

## 快速运行

在仓库根目录完成 `pnpm install --frozen-lockfile && pnpm build` 后：

```sh
node examples/bug-triage/host.mjs --help
node examples/bug-triage/host.mjs run --config template.yaml --data-dir state --policy owner.json
node examples/bug-triage/host.mjs status --data-dir state --policy owner.json
node examples/bug-triage/host.mjs decide --data-dir state --policy owner.json --approval <ID> --outcome approve
```

完整一步步可复制执行的本机审批演练见 [本机审批示例](../../docs/design/quickstart.md)。
