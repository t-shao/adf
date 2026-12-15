# 工单导入工作流对照

每组从同一个 `prepare` 检查点 Fork 出基线和提案。基线执行标准导入，提案用
`builtin:router` 按 `hasLegacy` 选择标准或旧格式分支。旧格式分支把工单 C 的
`summary` 映射到 `title`，缺少必填字段的 D 保持隔离。全程不调用模型。

独立验证器按冻结输入与预期值检查漏行、重复、错误映射、坏记录放行和隔离内容变更。
通过硬校验后，EvalGate 要求正确交付数至少增加 1 条。macOS Seatbelt 实跑结果如下。

| 用例 | 提案路由 | 基线交付 | 提案交付 | 判定 |
| --- | --- | --- | --- | --- |
| `with-legacy` | `legacy` | 2 | 3 | `accept` |
| `without-legacy` | `standard` | 2 | 2 | `reject` |

两组均可比。脚本还会在 Driver 重启后复核 `compare`、源 Run 事件位置及 CAS 中的提案、候选和评估报告。

## 复跑

在支持 Agent 和 Candidate 隔离且装有 Python 3 的宿主上，从仓库根目录执行。

```bash
umask 077
pnpm build && pnpm isolation --require all &&
  RUN_DIR=$(mktemp -d "${TMPDIR:-/tmp}/adf-workflow-ticket-import.XXXXXX") &&
  node benchmarks/workflow-ticket-import/run.mjs \
    --state-dir "$RUN_DIR/state" --out "$RUN_DIR/report.json"
```
