# 离线工单导入

在仓库根目录构建 ADF 依赖并安装样例的独立依赖。启动程序调用[工单工作流](../../benchmarks/workflow-ticket-import/langgraph/README.md)，关闭 LangSmith 和 LangChain 追踪。

```sh
pnpm install --frozen-lockfile
pnpm build
npm ci --prefix benchmarks/workflow-ticket-import/langgraph
node examples/ticket-import/host.mjs --help
state="$(mktemp -d)/state"
node examples/ticket-import/host.mjs --data-dir "$state"
node examples/ticket-import/host.mjs --data-dir "$state" --resume
```

首次运行选择新的私有目录。默认交付两条工单，隔离两条，结果写入 `report.json`。并行校验时在首次运行和续跑命令中都加上 `--parallel-validation`。续跑沿用同一目录的检查点和导入回执。
