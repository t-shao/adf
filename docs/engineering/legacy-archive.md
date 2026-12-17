# 历史 Driver 与基准归档

ADF 首版只运行原生 LangGraph 流程。不提供旧 Driver、旧 Inspector 或旧 IR 通用入口，也不转换旧检查点。原生 YAML 配置、本机 stdio、执行回执和独立验收继续保留。

旧实现、Stage 2/3 基准及 Python C1–C4 固定在[归档提交](https://github.com/t-shao/adf/tree/63cf432f0acc7feac19a99523e22ae8db2b9fa99)。在独立工作区复现，不要把旧模块复制回当前源码。CI 先验当前源码，再从相同提交独立构建，运行历史内核、评测归因和 Python 协议回归。完整历史测试仍可在该提交手动运行，不是首版门禁。

```sh
git fetch origin 63cf432f0acc7feac19a99523e22ae8db2b9fa99
git worktree add --detach ../adf-legacy 63cf432f0acc7feac19a99523e22ae8db2b9fa99
cd ../adf-legacy
pnpm install --frozen-lockfile
pnpm build
pnpm build:archive
python3 clients/python/test_conformance.py
```

C4 需要真实 Candidate 隔离。未配备隔离的宿主可用 `ADF_TEST_PROFILE=portable` 跑 C1–C3。历史编译器、Codex、AGY 和工单对照的运行说明均在归档提交中。普通验证不会调用真实账号。
