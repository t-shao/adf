# 历史 Driver 与基准归档

ADF 首版只运行原生 LangGraph 流程。不提供旧 Driver、旧 Inspector 或旧 IR 通用入口，也不转换旧检查点。模板 YAML 配置、本机 stdio、执行回执和独立验收继续保留。

旧实现、Stage 2/3 基准及 Python C1–C4 固定在[归档提交 `63cf432`](https://github.com/t-shao/adf/tree/63cf432f0acc7feac19a99523e22ae8db2b9fa99)。在独立工作区复现，不要把旧模块复制回当前源码。CI 先验当前源码，再从相同提交独立构建，运行历史内核、评测归因和 Python 协议回归。完整历史测试仍可在该提交手动运行，不是首版门禁。

```sh
git fetch origin tag legacy-driver-archive
git worktree add --detach ../adf-legacy 63cf432f0acc7feac19a99523e22ae8db2b9fa99
cd ../adf-legacy
pnpm install --frozen-lockfile
pnpm build
pnpm build:archive
pnpm --filter @adf/kernel test
pnpm qualify:evaluator --isolated
python3 clients/python/test_conformance.py
```

C4 需要真实 Candidate 隔离。未配备隔离的宿主可用 `ADF_TEST_PROFILE=portable` 跑 C1–C3。历史编译器、Codex、AGY 和工单对照的运行说明均在归档提交中。普通验证不会调用真实账号。

## 历史资料索引

以下路径相对于归档提交。请使用独立数据目录，旧图与检查点不导入当前运行。

- [产品蓝图和三层概设](https://github.com/t-shao/adf/tree/63cf432f0acc7feac19a99523e22ae8db2b9fa99/docs) 记录旧 IR、事件归约与协议边界。
- [Stage 1–3 规格与 LangGraph 迁移试验](https://github.com/t-shao/adf/tree/63cf432f0acc7feac19a99523e22ae8db2b9fa99/docs/design) 包括早期平面图、静态调用、评分循环、并行桥接、故障恢复与归因验证。旧开关和通用 Fork 仅适用于归档版本。
- [隔离与测试迁移审计](https://github.com/t-shao/adf/tree/63cf432f0acc7feac19a99523e22ae8db2b9fa99/docs/engineering) 保留旧系统矩阵与宿主证据。受限宿主仅在归档中使用 portable 配置，将上面的评测参数换成 `--portable`，Python 命令前加 `ADF_TEST_PROFILE=portable`。
