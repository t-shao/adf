# 真实对照报告

## macOS 复测（revision 2）

Agent 和 Candidate 均通过 Seatbelt 隔离预检。节点 C 通过 `stdin` 接收冻结的 `draft`，
生成与反思都通过 Codex CLI 复用 ChatGPT 登录，模型均为 `gpt-6.2-sol`。

| 项目 | 结果 |
| --- | --- |
| 预算实耗（开发 / 反思 / 验收基线 / 验收提案） | `2 / 2 / 1 / 1` |
| 独立验收 | 两侧均通过 16 项精确数值校验和性能校验和。每侧对原始与候选内核各取 5 组计时。 |
| `speedup` | 基线 `0.94174`，提案 `0.99700`，差值 `+0.05525` |
| EvalGate | `comparable: true`，超过 `+0.05` 门槛，判定 `accept` |
| 持久化 | Driver 重启后复核通过 |

结果限于这一个内核、固定保留工作负载和本次宿主。复跑见 [README](README.md)。

同一内核的后续早停对照中，两侧各调用 2 次，保留负载的 `speedup` 差值为 `+0.07728`。
节省调用数为 0，工作流验收未通过（`no_call_savings`）。

## Linux 首次预检（搜索前阻塞）

该次状态为 `blocked_before_search`，当时尚未测试 GEPA 改写能否生成数值正确且运行更快的内核。
这不是 `reject`、`no_change`，也不是验收运行后得到的 `comparable: false`。

重建原生组件后，在 Linux 宿主侧实际执行 `pnpm isolation --require all`：
Agent 通过（`bubblewrap`），Candidate 的 Landlock ABI 探测返回
`Function not implemented`，门禁以退出码 1 拒绝。未替换或放宽后端。
该宿主也未配置两个专用模型标识和凭据，当时的 Cloud 网络策略未列入反思 API 的域名。

| 项目 | 本次事实 |
| --- | --- |
| 基线 Prompt SHA-256 | `b6d67e777afa11a6b44b324a4242a7a7d8c340d13c5beebb550c9f4da1b0b61e` |
| 提案 Prompt / 两份真实 manifest | 搜索和真实实验未启动；无选定提案或已封存的真实实验 manifest |
| 观测到的工具链 | Linux x64，内核 6.18.64，Node v24.22.3，Codex CLI 0.172.0-alpha.2，Debian Clang 19.1.7；这是预检观测，不是一次成功真实 Run 的归因 |
| 预设条件 | `clang++ -O2 -std=c++17`；C 的超时 600 秒；两侧同一 `draft` / `read-only` / 单轮；EvalGate +0.05 个绝对单位 |
| 预算实耗 | 开发 0 / 8；反思 0 / 2；最终基线 0 / 1；最终提案 0 / 1 |
| 候选与报告摘要 | 无；没有提交验收 C |
| 16 项精确正确性、校验和、毫秒样本及中位数 | 未测 |
| `speedup` 差值、`compare` 与 EvalGate | 未计算、未调用、无结论 |

[宿主实际预检输出](evidence/real-preflight.json)。
