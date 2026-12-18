# GEPA × ADF：编译器内核 Prompt 单场景对照

本实验只替换标杆 B 工作流节点 C 的 Prompt 资产。C 的 `draft` 是标杆 A 的原始
`kernel.cpp`，基线指令仅将标杆 A 的 `previous.cpp` 改为 `draft`。
开发和验收各自从 B 完成后、C 尚未提交的静止检查点分叉。验收的两侧共用一个
检查点，各串行执行 C 一次。唯一目标是提高 `speedup`，EvalGate 门槛是
**+0.05 个绝对单位**，不是提高 5%。

节点 C 通过标准输入收到 B 绑定的 `draft` 源码。两侧都使用相同交付方式，模型无需
通过 shell 读取文件。实验账本将此方式冻结为 `inputDelivery: stdin`，旧文件输入版的
状态目录用于保留当时的证据。

## 1. 用真实 GEPA 跑离线闭环

在仓库根目录执行（VENV 和报告目录宜置于仓库之外）：

```bash
pnpm build
python3 -m venv "$VENV"
"$VENV/bin/python" -m pip install -r benchmarks/gepa-compiler-prompt/requirements.txt
node benchmarks/gepa-compiler-prompt/run.mjs --run-offline \
  --python "$VENV/bin/python" --out "$OFFLINE_REPORT_DIR"
```

离线入口调用 Vitest 专用夹具；生产 CLI、RPC 和配置不能选择 synthetic host。
`optimizer.py` 实际调用固定版本的 `gepa.optimize`；确定性提案通过官方
`custom_candidate_proposer` 接口注入。夹具只生成合成分数，不调用模型、
编译 C++ 候选或计时，也不构成系统隔离证明。

默认离线命令不需要构建归档版。它覆盖改善、退化、硬验证失败、
`no_change`，并检查重新打开后能读取同一结论而不重跑任务。
旧 Driver 的对照回归见[固定归档](../../docs/engineering/legacy-archive.md)，不属于默认离线命令。

## 2. 在合格宿主运行一次真实对照

- 按仓库说明配置 Linux 的 Bubblewrap + Landlock ABI ≥ 3，或 macOS 的 Seatbelt。
  `pnpm isolation --require all` 必须成功。不要在预检失败时换用无隔离后端。
- 给宿主注入专用密钥 `ADF_CODEX_API_KEY` 和 `GEPA_REFLECTION_API_KEY`，并固定
  `ADF_CODEX_MODEL` 与 `GEPA_REFLECTION_MODEL`。反思使用 OpenAI Chat Completions；
  两个模型的调用路径都需要宿主网络许可。不要把密钥写入命令行、报告或 Git。
- 使用隔离器可读的系统 `clang++`。若需指定路径，用 `ADF_TEST_CXX`；
  可用 `ADF_CODEX_EXECUTABLE` 指定 Codex CLI。真实入口固定工具版本、模型标识、
  C 的 600 秒超时、`read-only` 权限、输入/输出契约、单轮预算和 manifest 摘要。
  可先用 `--preflight` 只检查本地资格与配置，不调用模型；它不证明凭据有效。

```bash
pnpm isolation --require all &&
  node benchmarks/gepa-compiler-prompt/run.mjs --run-real \
    --state-dir "$PRIVATE_RUN_DIR" --python "$VENV/bin/python" --out "$REAL_REPORT_FILE"
```

`--reuse-codex-login` 让节点 C 和 GEPA 反思都通过 Codex CLI 使用本机 ChatGPT 登录。
先运行 `--preflight --reuse-codex-login`。该模式从 `CODEX_HOME`（默认 `~/.codex`）
使用当前用户所有且仅本人可访问的 `auth.json`，两个模型标识仍须显式设置。
反思在独立的 Agent 隔离目录中运行，禁用 Shell、插件、Apps 和网页搜索，只把 GEPA
的开发反馈请求传给 Codex。报告和预算账本记录 `codexAuth: chatgpt-file` 和
`reflectionTransport: codex-exec-v1`。这次对照使用 Codex CLI 反思协议。续跑时使用相同
选项和模型，沿用首次运行的状态目录。

`PRIVATE_RUN_DIR` 是当前用户的私有目录（0700）；发生中断可用同一目录重启，
不要新建目录来重置计数。需要代理时，用支持的 Node 版本加 `--use-env-proxy`。
成功执行后，`--out` 保存 JSON；即便结果为 `reject`，只要对照可比，
也报告实际差值。预检失败时写出 `blocked_before_search` 并返回非零退出码。

## 判定和证据边界

- 宿主在搜索前将开发和独立验收 manifest 摘要写入 SQLite；验收数据不进入
  GEPA 的训练集、验证集、反思输入或日志。真实开发集使用标杆 A 的 harness。
  验收使用单独固定的尺寸、输入和计时工作负载，仍检验同一数学定义。
- GEPA 的候选只有 `prompt`，反馈只有开发分数及筛选后的失败类别。
  不提供源码、诊断文本、候选产物、报告或验收摘要。编译生成节点 C 仍只收到
  同一个 `draft`。宿主从 Prompt 重建 Bundle，并只授权精确节点摘要。
- 宿主先持久扣账，再发起开发评测或反思，最多分别 8 次、2 次；已完成的同一
  Prompt 开发结果可直接复用，不再启动评测。中断不退款。验收基线和提案各有
  独立的一次性额度；重启用同一个 Run ID 复核，不启动额外候选。
- 无论 GEPA 内部是否接受一个提案，宿主都按开发分数选择**不同于基线且有开发
  结果**的最优 Prompt，平分取最早产生者。随后封存、写入完整的
  `EvolutionProposal`，并绑定实际开发 Run ID。无新 Prompt 则返回 `no_change`；
  中断且没有可评分提案时返回 `search_incomplete`，不冒充 `no_change`。
- 验收沿用标杆 A verifier 的编译、16 项精确等价验证、校验和对照与计时顺序。
  两侧原始/候选各 5 个毫秒样本，`speedup = median(original) / median(candidate)`。
  计时和标杆 A 一样使用墙钟时间，包含隔离启动与进程开销。
  硬验证未通过时报告失败阶段与诊断摘要，不把失败候选算成有效速度。报告中
  `speedupDelta` 是提案减基线；验收只声明本内核、本工作负载与本宿主结果。

本次记录见 `OFFLINE.md` 与 `REAL.md`。

The real benchmark now uses native LangGraph for development and holdout.
Run it in an interactive terminal: each Codex task requires approval of
the shown prompt, model, permissions and exact compiled envelope. Reopening
a completed run reads the saved checkpoints and evaluation evidence without
rerunning either arm. Use a fresh private state directory for the native
benchmark; old Driver checkpoints are not converted.

### Optional OTel diagnostics

Set `ADF_OTEL_ENDPOINT` to a complete OTLP/HTTP trace endpoint (for example,
`http://127.0.0.1:4318/v1/traces`). Tracing remains opt-in. The real benchmark
emits separate `adf.approval` spans for fresh, interactive Codex launch
decisions and `adf.reflection` spans for charged GEPA reflection calls.
Reusing a recorded approval does not create a second wait span. Reflection
distinguishes a completed reply from a failure; timeouts carry the
`adf.failure.kind=timeout` classification.

Group spans by the root's `adf.run.correlation_id`. Within that run,
`adf.development.attempt` is the development ledger slot. It is shared by the
development work and the reflection that used that attempt; it is not a
global workflow ID. A cached evaluation preserves its original slot without
re-executing the node. Keep the prompt, visible session transcript, candidate,
and evaluation evidence in the owner-controlled run records, not in OTel.
Sampling or collector errors can omit spans. The durable ledger and
evaluation reports remain authoritative.
