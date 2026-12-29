# Compiler Opt 独立工作流样例

[外部工作流接入指南](../../docs/guides/external-workflows.md) · [自主运行与工作台示例](../autonomous-runs/README.md) · [原生 C++ 编译优化示例](../native-compiler/README.md)

本目录将迭代编译/代码优化工作流（`prepare → generate → evaluate → select ↔ consume`）及其独立留出验证（Holdout / Prompt Pair / RSI）作为独立的 `RegisteredWorkflow` 样例提供，不内置于 `@adf/runtime` 或 `@adf/cli` 核心包中。

## 文件说明

- [workflow.mjs](workflow.mjs)：`compilerOptWorkflow`（`id: 'compiler-opt'`、`revision: 'v1'`），演示动态 `objective(parameters)`、领域 `EvalSpec` 固定、`evaluation(parameters, nodes)` 契约收敛、多指标交付、终态批量 `feedback[]`（包含每轮通过与拒绝事实）、`evidence()` 轮次证明与 `trend()` 曲线投影。
- [graph.mjs](graph.mjs) / [operations.mjs](operations.mjs)：原生 LangGraph 状态图、候选选优逻辑与操作键封装。
- [validation.mjs](validation.mjs) / [prompt-pair.mjs](prompt-pair.mjs)：独立的 `compilerValidation`、`prepareCompilerHoldout` 与双分支对照实现（基于 `@adf/cli` 的 `prepareLocalTrials` 与 `@adf/runtime/host` 公开能力构建）。
- [submitter.mjs](submitter.mjs)：供工作台 `--allow-explore` 复用的显式 `ExplorationSubmitter`。
- [host.mjs](host.mjs)：独立宿主 CLI / 工作台 / stdio 入口。

## 配置格式

所有业务参数（`generator`、`evalSpec` 与可选 `routerThreshold`）统一放在标准注册 YAML 的 `parameters` 下：

```yaml
template: compiler-opt
revision: v1
budget:
  maxIterations: 4
input:
  path: ./source.cpp
parameters:
  generator:
    runner: shell-exec
    strategy: true
    command:
      executable: /usr/bin/python3
      args: ["-I", "./optimize.py"]
  evalSpec:
    metric: speedup
    direction: maximize
    aggregation: median
    verifierExecutable: /usr/bin/python3
    toolchainVersion: clang/v1
    compilerArgs: ["-O3"]
    verifier:
      path: ./verify.py
    testSet:
      path: ./tests.json
    referenceOutput:
      path: ./ref.json
  routerThreshold: 1.5
```

## 快速运行

在仓库根目录完成 `pnpm install --frozen-lockfile && pnpm build` 后：

```sh
node examples/compiler-opt/host.mjs --help
# 查看完整多任务、工作台、Artifact 分叉与 RSI 演示：
python3 examples/autonomous-runs/run.py --demo --open
```
