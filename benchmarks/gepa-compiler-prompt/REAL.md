# 真实对照报告：搜索前被阻塞

**状态：`blocked_before_search`。尚不能判断 GEPA 改写是否生成数值正确且运行更快的内核。**
这不是 `reject`、`no_change`，也不是验收运行后得到的 `comparable: false`。

重建原生组件后，在 Linux 宿主侧实际执行 `pnpm isolation --require all`：
Agent 通过（`bubblewrap`），Candidate 的 Landlock ABI 探测返回
`Function not implemented`，门禁以退出码 1 拒绝。未替换或放宽后端。
当前宿主也未配置两个专用模型标识和凭据；当前 Cloud 网络策略未列入反思 API 的域名。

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

[宿主实际预检输出](evidence/real-preflight.json)。下一次只应在通过全部隔离预检、能访问
模型服务且已注入专用凭据和固定模型标识的宿主上启动真实实验。本次离线合成分数
不得用于回答性能问题。
