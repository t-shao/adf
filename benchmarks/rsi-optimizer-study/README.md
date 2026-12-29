# 外部优化器与 ProjectRsi

Exp-1 验证多任务 GEPA 能否用开发诊断生成候选，再由宿主完成严格提名、独立终测和所有者评审。离线夹具使用真实算子的任务身份、合成评分和合成回执，验证治理流程。Exp-2 可用相同开发任务、评分规则和预算上限比较四个实验臂。

| 实验臂 | 开发策略 |
| --- | --- |
| B0 | 只评测基线 |
| B1 | 基于开发反馈反思一次 |
| B2 | 从同一基线串行生成多个候选，按均值选优 |
| B3 | GEPA 搜索，可启用独立 Pareto 集和 Merge。离线测试也可注入 searchDriver |

## 数据边界

任务形状与源码 SHA-256 来自 `examples/native-compiler/workloads.py` 的 SEEDS 和 PAIRS。任务摘要绑定算子、形状、重复次数与源码摘要。每次搜索前由 `checkSplit` 校验并由 `registerSplit` 冻结。

- `dev_feedback` 默认包含 histogram-64、histogram-128、matmul-64、matmul-96。GEPA 用它们构造 ASI 反思输入。
- `dev_pareto` 默认空，GEPA 回退到训练集。Exp-2 可设置 `splitOptions.devPareto = ['histogram-32', 'matmul-128']`。**两组都属于 `split.development`**。
- `split.selection` 默认空。`split.final` 默认使用 boxfilter-5 和 boxfilter-7。三分区的任务摘要、源码摘要和算子族互斥。
- 优化器只接收开发任务 ID、Prompt 和白名单 ASI 字段。宿主负责从开发结果中提取摘要，隔离终测资料。GEPA 子进程使用 `python -I`、临时工作目录和最小环境，NDJSON 日志权限为 0600。

## 接入与恢复

参考 `packages/cli/tests/rsi-optimizer-study.test.ts` 的 `fixture`。每个实验臂使用独立项目目录和 `StudyLedger`，固定相同的 `dev` 与 `reflect` 上限。调用 `runRsiOptimizerStudy(host)`，结束后关闭项目和账本。

- 开发评测按 Prompt 与任务摘要双键缓存。每次实际评测和反思在调用前扣账，失败或中断保留消耗。GEPA 的 `maxMetricCalls` 计数包含缓存命中，实际支出以 `budgetSpent` 为准。
- 宿主只对覆盖全部开发任务且**全部通过开发硬校验**的非基线候选计算均值，并且当基线全通过时要求候选均分严格高于基线，平分取最早提案。严格 RSI 校验引用的开发证据和 2048 字节连续编辑上限。超限会抛错，仍可用 `ledger.telemetry()` 读取记录。
- 误伤率是严格超限但行级多区段通过的提案数除以全部非基线提案数。行级 LCS 按完整行计费，超过 400 万个表格单元时把剩余区域合并计费。
- 终测中断后用原目录和配置重新打开项目及账本。已领取的任务只能用 `recover` 读取原回执，缺失时停止。通过评审后由所有者决定是否调用 `project.rsi.publish(reviewId, decision)`。

## 验证

在仓库根目录执行。默认使用 Node 的 SQLite 和离线夹具。

```sh
pnpm build
pnpm --filter @adf/cli test rsi-optimizer-study
```

真实 GEPA 联调使用独立虚拟环境。两个模式都用确定性宿主回调，无需模型凭据。

```sh
python3 -m venv /tmp/adf-rsi-gepa
/tmp/adf-rsi-gepa/bin/python -m pip install 'gepa==0.1.4'
ADF_GEPA_PYTHON=/tmp/adf-rsi-gepa/bin/python pnpm --filter @adf/cli test rsi-optimizer-study
```

`offline` 通过 `custom_candidate_proposer` 传递结构化数据集。`real` 通过 `reflection_lm` 传递 GEPA 渲染的反思提示。两种模式都由宿主提供 `reflect`。

## 本机实测

在 Apple Silicon 上执行 `pnpm build` 后，先检查 Apple Clang、Python 3.11+、Agent 与 Candidate 的 Seatbelt、Codex CLI 的 ChatGPT 登录以及 GEPA 版本。登录使用 `CODEX_HOME` 下仅所有者可读的 `auth.json`，默认目录为 `~/.codex`。预检无需状态目录，失败时退出码为 1。预检只检查登录状态，模型可用性由实际调用确认。

```sh
node benchmarks/rsi-optimizer-study/live.mjs --preflight --python /tmp/adf-rsi-study-venv/bin/python
```

运行命令授权该实验在预算内自动执行只读 Codex 生成与反思。每个实验臂使用独立的 0700 目录。重启时复用原目录和相同参数。报告写到 stdout，进度写到 stderr，可用 `--out` 另存一份 0600 的 JSON。

```sh
node benchmarks/rsi-optimizer-study/live.mjs --arm B3 \
  --state-dir /tmp/adf-rsi-live-b3 --python /tmp/adf-rsi-study-venv/bin/python \
  --out /tmp/adf-rsi-live-b3/report.json
```

默认生成模型为 `gpt-6.2-sol`，反思沿用同一模型。可用 `--model` 和 `--reflection-model` 分别设置。B0、B1、B2 可省略 `--python`。默认 `--dev-budget 12 --reflect-budget 2 --minibatch 2`，传入 `--use-merge` 开启 GEPA Merge。

实测默认使用 `--dev-feedback histogram-64,matmul-64 --dev-pareto histogram-32,matmul-96 --final boxfilter-5,boxfilter-7`。传入 `--dev-pareto ''` 关闭独立 Pareto 集。开发任务保留形状与重复次数摘要，终测任务用源码 SHA-256 与回执对齐。每项任务固定独立 EvalSpec，由原生验证器执行 40 组等价校验、失败时探测反例、通过后交替计时 7 对。

终测准备只复制源码并保存检查点。通过严格提名后，每个终测任务分别生成基线和提案候选，`--min-improvement 0.05` 要求每项任务的加速比至少增加 0.05。报告中的 `finalRuns` 计数为已完成的双臂任务数。超出 2048 字节连续编辑限制时，报告标记 `rejected_by_strict_edit_budget`，保留候选、编辑统计和开发得分，终测次数为零。评审通过后仍需所有者决定是否发布。

## Exp-1 本机实测记录

2026 年 12 月，Apple Silicon macOS ARM64、Apple Clang 21.0.0（`-O3 -std=c++17`）、Agent 与 Candidate 均启用 Seatbelt、`codex-cli 0.174.0`（`gpt-6.2-sol`）、`gepa==0.1.4`。两轮均采用默认分区（`dev_feedback = histogram-64, matmul-64`，`dev_pareto = histogram-32, matmul-96`，`final = boxfilter-5, boxfilter-7`）与预算（`dev = 12`，`reflect = 2`，`minibatch = 2`，`--use-merge`）。

| 轮次 | 反思约束 | 候选编辑字节（连续 / 多区段） | 误伤（`falsePositive`） | 最优候选开发均分（对比基线） | 终测与裁决 |
| --- | --- | --- | --- | --- | --- |
| 第 1 轮（8m11s） | 无增量与防特化约束 | `5,389 / 5,393`、`5,044 / 5,046` | 0 / 2 | 2.89×（3/4） vs 基线 4.07×（4/4） | `rejected_by_strict_edit_budget`（`finalRuns = 0`） |
| 第 2 轮（11m21s） | 加增量（≤ 1,400 B）与防特化约束 + 开发门槛 | `964 / 964`、`908 / 908` | 0 / 2 | 4.29×（4/4） vs 基线 3.31×（3/4） | `reviewed` / **`reject`**（`finalRuns = 2`） |

- **第 1 轮观察**：未加约束时，GEPA 将 `histogram-64` / `matmul-64` 的具体公式与测速数字整篇写进 5 KB Prompt，在 `dev_feedback` 上双双提速（`5.33× → 5.45×`、`2.42× → 2.61×`），但一进入独立的 `dev_pareto` 即暴露过拟合（`histogram-32` 硬校验失败、`matmul-96` 退化至 `3.49×`），且被严格 2048 字节上限拦在终测之外。
- **第 2 轮观察**：加入增量与防特化约束后，两个候选均为约 900–964 字节的单段通用修订，全部通过严格 2048 字节准入。入选候选（`proposalId = 68063ee5...`，`reviewId = f99b45fc...`）在 4 个开发任务全通过（均分 `4.29×`），随后经 `ProjectRsi.runTrial` 执行 `boxfilter-5`（基线失败 / 提案 `2.69×`）与 `boxfilter-7`（基线 `2.53×` / 提案失败），最终被 `EvalGate` 判定 `reject`，未发布至 `stable`。
- **边界说明**：两轮实测验证了外部优化器与严格 `ProjectRsi` 的端到端兼容性以及 `editBytes <= 2048` 零误伤（0/4），同时暴露了单轮代码生成的正确性方差；样本量与单宿主条件不足以得出不同优化算法的统计收益结论。
