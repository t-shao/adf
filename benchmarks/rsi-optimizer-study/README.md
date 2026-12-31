# 外部优化器与 ProjectRsi

Exp-1 验证多任务 GEPA 能否用开发诊断生成候选，再由宿主完成严格提名、独立终测和所有者评审。离线夹具使用真实算子的任务身份、合成评分和合成回执，验证治理流程。Exp-2 可用相同开发任务、评分规则和预算上限比较四个实验臂。

| 实验臂 | 开发策略 |
| --- | --- |
| B0 | 只评测基线 |
| B1 | 基于开发反馈反思一次 |
| B1-GEPA | 复用 B3 的 GEPA 首轮反思，最多反思一次，关闭 Merge |
| B2 | 从同一基线串行生成多个候选，按均值选优 |
| B3 | GEPA 搜索，可启用独立 Pareto 集和 Merge。离线测试也可注入 searchDriver |

## 数据边界

原有八项任务的形状与源码 SHA-256 来自 `examples/native-compiler/workloads.py` 的 SEEDS 和 PAIRS。任务摘要绑定算子、形状、重复次数与源码摘要。每次搜索前由 `checkSplit` 校验并由 `registerSplit` 冻结。

- `dev_feedback` 默认包含 histogram-64、histogram-128、matmul-64、matmul-96。GEPA 用它们构造 ASI 反思输入。
- `dev_pareto` 默认空，GEPA 回退到训练集。Exp-2 可设置 `splitOptions.devPareto = ['histogram-32', 'matmul-128']`。**两组都属于 `split.development`**。
- `split.selection` 默认空。`split.final` 默认使用 boxfilter-5 和 boxfilter-7。三分区的任务摘要、源码摘要和算子族互斥。
- 优化器只接收开发任务 ID、Prompt 和白名单 ASI 字段。宿主负责从开发结果中提取摘要，隔离终测资料。GEPA 子进程使用 `python -I`、临时工作目录和最小环境，NDJSON 日志权限为 0600。

## 接入与恢复

参考 `packages/cli/tests/rsi-optimizer-study.test.ts` 的 `fixture`。每个实验臂使用独立项目目录和 `StudyLedger`，分别固定 `dev` 与 `reflect` 上限。调用 `runRsiOptimizerStudy(host)`，结束后关闭项目和账本。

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
python3 -m venv "$VENV"
"$VENV/bin/python" -m pip install 'gepa==0.1.4'
ADF_GEPA_PYTHON="$VENV/bin/python" pnpm --filter @adf/cli test rsi-optimizer-study
```

`offline` 通过 `custom_candidate_proposer` 传递结构化数据集。`real` 通过 `reflection_lm` 传递 GEPA 渲染的反思提示。两种模式都由宿主提供 `reflect`。

## 本机实测

在 Apple Silicon 上执行 `pnpm build` 后，先检查 Apple Clang、Python 3.11+、Agent 与 Candidate 的 Seatbelt、Codex CLI 的 ChatGPT 登录以及 GEPA 版本。登录使用 `CODEX_HOME` 下仅所有者可读的 `auth.json`，默认目录为 `~/.codex`。预检无需状态目录，失败时退出码为 1。预检只检查登录状态，模型可用性由实际调用确认。

```sh
node benchmarks/rsi-optimizer-study/live.mjs --preflight --python "$VENV/bin/python"
```

运行命令授权该实验在预算内自动执行只读 Codex 生成与反思。每个实验臂使用独立的 0700 目录。重启时复用原目录和相同参数。报告写到 stdout，进度写到 stderr，可用 `--out` 另存一份 0600 的 JSON。

```sh
node benchmarks/rsi-optimizer-study/live.mjs --arm B3 \
  --state-dir "$STATE_DIR" --python "$VENV/bin/python" \
  --out "$STATE_DIR/report.json"
```

默认生成模型为 `gpt-6.2-sol`，反思沿用同一模型。可用 `--model` 和 `--reflection-model` 分别设置。B0、B1、B2 可省略 `--python`。默认 `--dev-budget 12 --reflect-budget 2 --minibatch 2`，传入 `--use-merge` 开启 GEPA Merge。

实测默认使用 `--dev-feedback histogram-64,matmul-64 --dev-pareto histogram-32,matmul-96 --final boxfilter-5,boxfilter-7`。传入 `--dev-pareto ''` 关闭独立 Pareto 集。开发任务保留形状与重复次数摘要，终测任务用源码 SHA-256 与回执对齐。每项任务固定独立 EvalSpec，由原生验证器执行 40 组等价校验、失败时探测反例、通过后交替计时 7 对。

终测准备只复制源码并保存检查点。通过严格提名后，每个终测任务分别生成基线和提案候选，`--min-improvement 0.05` 要求每项任务的加速比至少增加 0.05。报告中的 `finalRuns` 计数为已完成的双臂任务数。超出 2048 字节连续编辑限制时，报告标记 `rejected_by_strict_edit_budget`，保留候选、编辑统计和开发得分，终测次数为零。评审通过后仍需所有者决定是否发布。

## Exp-2 四臂对照

在仓库根目录运行。预检只执行一次，允许省略状态目录。第二条命令会在预算内调用模型。

```sh
node benchmarks/rsi-optimizer-study/exp2.mjs --preflight --python "$VENV/bin/python"

node benchmarks/rsi-optimizer-study/exp2.mjs \
  --state-dir "$STATE_DIR" --python "$VENV/bin/python" \
  --out "$STATE_DIR/summary.json" --markdown-out "$STATE_DIR/summary.md"
```

默认按 B0、B1、B2、B3 串行运行。用 `--arms B2,B3` 可选子集。B0 固定 6 次开发评测和 0 次反思，B1 固定 12 次评测和 1 次反思。B2 与 B3 共享同样的预算上限，默认各 24 次评测和 4 次反思，可用 `--dev-budget` 和 `--reflect-budget` 调整。B3 开启 Merge，搜索结束后依次补齐基线、GEPA 胜出者和其他候选。其他候选按已测均分降序排列，平分时先补最早提案。

默认生成模型为 `gpt-6.2-sol`，反思沿用生成模型。可通过 `--model` 和 `--reflection-model` 指定。默认 `--minibatch 2 --min-improvement 0.05`。

- `--dev-feedback` 默认包含 histogram-64、histogram-128、matmul-64、matmul-96。`--dev-pareto` 默认包含 histogram-32、matmul-128。六项均登记在 `split.development`。
- `--final` 默认包含 boxfilter-5、boxfilter-7、conv1d-5、conv1d-9。两个终测算子族及其任务和源码摘要均与开发集互斥。
- `conv1d` 逐行执行水平卷积，边界复制最近像素。半径为 `taps / 2`，偏移 `dx` 的权重为 `radius + 1 - abs(dx)`。每个像素输出一个未经除法归一化的 `uint32_t` 和，九点卷积最大值为 6375。两项均使用 1024 × 4096 的 mixed 输入，五点重复 16 次，九点重复 12 次。本目录的 `harness.cpp` 和 `verify.py` 负责 40 组逐项校验、最小反例探测及 7 对交替计时。

正式运行要求 0700 的 `--state-dir`。每臂独立使用同名子目录，在根目录写入 0600 的 `B0-report.json` 等报告。以相同配置重跑时，宿主校验冻结参数后复用已完成报告，未完成的臂按账本和回执恢复。汇总 JSON 写到 stdout，Markdown 表写到 stderr。两个可选输出文件均为 0600。

开发通过率的分母是全部开发任务，均分只计已测任务，硬校验失败记零分。终测分别统计基线和提案的通过率。仅对双方均通过的任务计算提案加速比除以基线加速比，`geomMeanRatio` 是这些比值的等权几何平均，`worstTaskDelta` 是最小比值减一。没有双通过任务时两项均为 `null`。B0 只跑开发基线，终测次数为零。

## Exp-2.1 首轮反思与多轮搜索

保留 Exp-2 默认四臂和单轮输出。显式指定 `--arms B1-GEPA,B2,B3` 可在同一开发集与终测集上对照三种策略。B1-GEPA 和 B3 都要求 `--python`，使用相同的 GEPA 0.1.4、反馈集、Pareto 集、反思小批量、提示渲染和防特化约束。两臂都优先补齐基线和 GEPA 胜出者，再按已测均分补齐其他候选。只有完整覆盖开发集且通过硬校验的候选能参与提名。

B1-GEPA 固定 12 次开发评测和至多 1 次反思，始终关闭 Merge。B3 默认 24 次评测和 4 次反思，开启 Merge。两臂的差异衡量额外搜索预算与 Merge 的联合效果。B2 与 B3 共享预算，B2 每次从同一基线独立反思。可用 `selectedSequences` 检查胜出候选的提案顺序，`null` 表示该轮无入选候选。

### 终测规则

- `--gate eval-gate` 是默认值，要求双方逐题通过硬校验，每题加速比至少增加 `--min-improvement` 指定的绝对值。
- `--gate workflow-rule` 在准备终测前通过 `ProjectRsi.registerRule` 登记规则，绑定源码及阈值。提案必须全过，基线仅允许 `correctness_failed`。编译错误、超时和其他失败均拒绝。通过的任务必须有有限正加速比，双通过任务的提案与基线加速比之比逐题至少为 0.95。
- 修复至少一题时，双通过任务的等权几何均比须达到 1.0。全部基线均被修复时可直接通过。基线全过时，几何均比须达到 `1 + minImprovement`，默认 1.05。通过评审后仍需所有者决定是否发布。逐臂报告的 `finalResults` 保留双方的 `failureCategory`。

### 三轮独立重复

```sh
node benchmarks/rsi-optimizer-study/exp2.mjs --preflight \
  --arms B1-GEPA,B2,B3 --gate workflow-rule --replicates 3 \
  --python "$VENV/bin/python"

node benchmarks/rsi-optimizer-study/exp2.mjs \
  --arms B1-GEPA,B2,B3 --gate workflow-rule --replicates 3 \
  --python "$VENV/bin/python" --state-dir "$STATE_DIR" \
  --out "$STATE_DIR/summary.json" --markdown-out "$STATE_DIR/summary.md"
```

`--replicates` 接受正整数，默认为 1。多轮运行依次创建 `r1/`、`r2/`、`r3/` 等目录，每轮每臂独立保存 SQLite 账本、项目、检查点与报告。例如 `r2/B1-GEPA/` 保存运行状态，`r2/B1-GEPA-report.json` 保存报告。中断后用相同命令和目录续跑，已完成的臂从冻结账本复用报告。已领取的终测只允许读取原有终态证据，缺失时停止。

多轮 JSON 的 `replicates` 按轮保存单轮汇总，`aggregate` 按臂统计。stderr 和可选 Markdown 文件先列聚合表，再列逐轮明细。提名率和评审通过率以总轮数为分母，后者只计 `requires_owner_review`。误伤率以全部提案为分母。终测通过率以实际完成的终测任务为分母，净增为提案通过数减基线通过数。几何均比按所有双通过任务等权计算，最差变化取这些任务的最小比值减一。无双通过任务时两项为 `null`。

## Exp-1 本机实测记录

2026 年 12 月，Apple Silicon macOS ARM64、Apple Clang 21.0.0（`-O3 -std=c++17`）、Agent 与 Candidate 均启用 Seatbelt、`codex-cli 0.174.0`（`gpt-6.2-sol`）、`gepa==0.1.4`。两轮均采用默认分区（`dev_feedback = histogram-64, matmul-64`，`dev_pareto = histogram-32, matmul-96`，`final = boxfilter-5, boxfilter-7`）与预算（`dev = 12`，`reflect = 2`，`minibatch = 2`，`--use-merge`）。

| 轮次 | 反思约束 | 候选编辑字节（连续 / 多区段） | 误伤（`falsePositive`） | 最优候选开发均分（对比基线） | 终测与裁决 |
| --- | --- | --- | --- | --- | --- |
| 第 1 轮（8m11s） | 无增量与防特化约束 | `5,389 / 5,393`、`5,044 / 5,046` | 0 / 2 | 2.89×（3/4） vs 基线 4.07×（4/4） | `rejected_by_strict_edit_budget`（`finalRuns = 0`） |
| 第 2 轮（11m21s） | 加增量（≤ 1,400 B）与防特化约束 + 开发门槛 | `964 / 964`、`908 / 908` | 0 / 2 | 4.29×（4/4） vs 基线 3.31×（3/4） | `reviewed` / **`reject`**（`finalRuns = 2`） |

- **第 1 轮观察**：未加约束时，GEPA 将 `histogram-64` / `matmul-64` 的具体公式与测速数字整篇写进 5 KB Prompt，在 `dev_feedback` 上双双提速（`5.33× → 5.45×`、`2.42× → 2.61×`），但一进入独立的 `dev_pareto` 即暴露过拟合（`histogram-32` 硬校验失败、`matmul-96` 退化至 `3.49×`），且被严格 2048 字节上限拦在终测之外。
- **第 2 轮观察**：加入增量与防特化约束后，两个候选均为约 900–964 字节的单段通用修订，全部通过严格 2048 字节准入。入选候选（`proposalId = 68063ee5...`，`reviewId = f99b45fc...`）在 4 个开发任务全通过（均分 `4.29×`），随后经 `ProjectRsi.runTrial` 执行 `boxfilter-5`（基线失败 / 提案 `2.69×`）与 `boxfilter-7`（基线 `2.53×` / 提案失败），最终被 `EvalGate` 判定 `reject`，未发布至 `stable`。
- **边界说明**：两轮实测验证了外部优化器与严格 `ProjectRsi` 的端到端兼容性以及 `editBytes <= 2048` 零误伤（0/4），同时暴露了单轮代码生成的正确性方差；样本量与单宿主条件不足以得出不同优化算法的统计收益结论。

## Exp-2 本机实测记录

2026 年 12 月，同台 Apple Silicon macOS ARM64 宿主、Apple Clang 21.0.0（`-O3 -std=c++17`）、Agent 与 Candidate 均启用 Seatbelt、`codex-cli 0.174.0`（`gpt-6.2-sol`）、`gepa==0.1.4`。使用 `exp2.mjs` 默认分区（6 项 `split.development` + 4 项跨族 `split.final`：`boxfilter-5, boxfilter-7, conv1d-5, conv1d-9`）与默认预算串行跑完四臂，总耗时 1 小时 26 分 47 秒。

| 臂 | 预算（开发 / 反思） | 耗时 | 开发基线 → 入选 | 编辑字节（连续 / 多区段） | 误伤（`falsePositive`） | 终测通过率（基线 vs 提案） | 双通过几何均比 / 最差变化 | 严格 `EvalGate` 裁决 |
| --- | ---: | ---: | --- | --- | ---: | --- | ---: | --- |
| B0 | 6 / 0 | 4.9 min | 6/6 · 4.32× | — | — | — | — | `no_candidate` |
| B1 | 12 / 1 | 10.3 min | 6/6 · 4.17× → 4.14×（未超基线） | `872 / 872` | 0 / 1 | 0 / 0 | — | `no_candidate` |
| B2 | 24 / 4 | 29.7 min | 5/6 · 3.34× → 候选 3 6/6 · 4.09× | `750–890`（1 hunk） | 0 / 4 | 1/4 vs 1/4 | 0 对双通过 | `reject` |
| B3 | 24 / 4 | 41.8 min | 5/6 · 3.82× → 候选 1 6/6 · 4.15× | `710–1,395`（1 hunk） | 0 / 4 | **2/4 vs 4/4** | **1.033× / +0.12%** | `reject` |

- **B3 跨族逐项终测**：`boxfilter-5`（基线失败 → 提案 `2.62×`）、`boxfilter-7`（基线失败 → 提案 `2.59×`）、`conv1d-5`（基线 `3.152×` → 提案 `3.156×`，`+0.12%`）、`conv1d-9`（基线 `3.874×` → 提案 `4.128×`，`+6.58%`）。B2 同期在四项终测上仅通过 `conv1d-9`（`4.02×`），其余三项均未过硬校验。
- **可迁移反思内容**：B3 入选候选 1（仅改动 710 字节）从开发侧编译/校验 ASI 归纳出 ARM64 NEON 指令签名与 `high-half` 宽化操作需传全宽向量的通用规则，未硬编码具体算子或尺寸。
- **门禁与预算观察**：合并 Exp-1 与 Exp-2 共 13 个真实候选，`editBytes <= 2048` 误伤率为 **0/13（0%）**。B3 虽在终测 4/4 全过且双通过任务全优，但因 `live.mjs` 启用了 `requireBaselineHardGatePass: true`（`boxfilter-5/7` 基线失败被判不可比）及逐题 `+0.05` 门槛（`conv1d-5` 为 `+0.004`）仍获 `reject`；对于同时改善正确性与性能的资产，更适合使用 `ProjectRsi.registerRule(..., { allowFailedBaseline: true })`。
- **边界说明**：B3 胜出的是第 1 轮反思产物而非 Merge 产物，尚不能证明 `use_merge` 在 24 次评测额度内产生额外收益；且每项终测均为单次生成（`n = 1`），若需正式发布建议做多试次配对复验。

## Exp-2.1 本机三轮实测记录与结论

此前归档的 Exp-2.1 `r3/B3` 耗时 `1788.4s` 仅计入超时后的续跑段，表中 B3 总耗时也沿用这一口径。后续运行会累计中断前和续跑段的耗时。

2026 年 12 月，同台 Apple Silicon macOS ARM64 宿主、Apple Clang 21.0.0（`-O3 -std=c++17`）、Agent 与 Candidate 均启用 Seatbelt、`codex-cli 0.174.0`（`gpt-6.2-sol`）、`gepa==0.1.4`。使用 `--arms B1-GEPA,B2,B3 --replicates 3 --gate workflow-rule`，共完成 9 组独立实验（累计 180 次开发评测、27 次反思、20 组跨族双臂终测；第 3 轮 B3 在第 17 开发槽遇到一次 `codex_process_timeout` 后，原样重跑命令复用前 8 组报告并无损续完收尾）。

| 臂 | 轮数 | 提名率 | 通过 `WorkflowRule` 评审 | 入选序号 | 总预算（开发 / 反思） | 总耗时 | 严格 2048 准入 / 误伤率 | 终测基线通过 | 终测提案通过 | 净增 | 双通过数 | 几何均比 | 最差变化 |
| --- | ---: | ---: | ---: | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| B1-GEPA | 3 | 0/3 (0.0%) | 0/3 (0.0%) | —, —, — | 36 / 3 | 30.9 min | 3/3 · 0.0% | 0/0 | 0/0 | 0 | 0 | — | — |
| B2 | 3 | 2/3 (66.7%) | 1/3 (33.3%) | 3, —, 1 | 72 / 12 | 83.8 min | 12/12 · 0.0% | 6/8 (75%) | 6/8 (75%) | 0 | 5 | 1.008× | -2.79% |
| B3 | 3 | 3/3 (100.0%) | 1/3 (33.3%) | 2, 4, 4 | 72 / 12 | 88.6 min | 12/12 · 0.0% | 9/12 (75%) | 9/12 (75%) | 0 | 7 | 1.007× | -2.91% |

- **逐轮终测裁决**：第 1 轮 B2（`seq=3`，终测 `4/4 vs 3/4`、`+1.1%`）与第 2 轮 B3（`seq=4`，终测 `4/4 vs 3/4`、`+1.8%`）通过 `WorkflowRule` 进入 `requires_owner_review`（均未自动发布）；第 1 轮 B3（`3/4 vs 2/4`）、第 3 轮 B2（`2/4 vs 3/4`）与第 3 轮 B3（`2/4 vs 4/4`）均被正确拦截为 `reject`。
- **核心结论**：
  1. **开发拟合 ≠ 跨族泛化**：在 6 项开发任务上，多轮 GEPA（3/3 提名）明显优于单次反思 `B1-GEPA`（0/3）并略高于简单独立采样 `B2`（2/3）；但在未见跨族终测（`boxfilter + conv1d`）上，B3 与 B2 的通过率（均为 `75% vs 75%`、净增 `0`）、评审通过率（均为 `1/3`）和双通过几何均比（`+0.7%` vs `+0.8%`）均基本打平且净收益接近于零。
  2. **严格 RSI 2048 字节上限无需放宽**：合并 Exp-1、Exp-2、Exp-2.1 共 **40 个真实模型候选**，误伤率均为 **0/40（0.00%）**。
  3. **架构决策**：在强模型 + 小预算 + 跨算子族通用 Prompt 场景下，不默认启用 GEPA，也不将通用 Optimizer Bridge 沉淀进 `@adf/runtime/host` 核心包；现有外环对接 + `ProjectRsi` 严格终测底座已验证可靠。
