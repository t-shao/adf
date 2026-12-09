# 目标 A：69 项被隔离能力阻塞的测试逐项审计

基线为上轮 Linux Compatibility 工作树：383 passed、69 skipped。审计单位为 Vitest 的
具体 test case（参数化用例按展开数计），不是文件数。“离线”不代表真实 OS 隔离得到
验证；“拆分”表示新增离线业务回归，包含实际执行/凭据断言的原系统用例保留。
完整 system profile 仍执行真实业务流程和系统测试。

## Runtime（原 13 项）

| 原用例 / 文件 | 展开数 | 分类与处理 |
|---|---:|---|
| Stage2B — four real clang++ iterations, C3 and CAS reopen | 1 | 系统：真实编译与候选执行 |
| Stage2B — real OS write boundary | 1 | 系统：真实写边界 |
| Stage2B — strict verifier input/result protection | 1 | 系统：真实读写保护 |
| Stage2B — external baseline attribution and Debug credentials | 1 | 拆分：归因结构、报告可信度用固定测量夹具；真实进程凭据验证保留 |
| Stage2B — unavailable compiler, empty toolchain facts | 1 | 拆分：空 toolchain 清单拒绝离线验证；真实候选编译器不可用分类保留 |
| Stage2C — explicit Debug Codex credentials and filesystem boundary | 1 | 系统：真实凭据隔离及文件系统 |
| Stage2C — Codex sandbox drift between comparable forks | 1 | 离线：冻结权限、对照比较 |
| Stage2C — untrusted Codex preview in production/debug | 1 | 离线：真实 executable allowlist、拒绝探测、sentinel 不出现 |
| Stage2C — confirmed submit before restarted credentials | 1 | 离线：确认顺序、重启持久化 |
| Stage2C — upstream Codex candidate and auxiliary shell policy | 1 | 离线：生成器归因和辅助节点权限 |
| Stage2C — losing candidate policy differs from winner | 1 | 离线：历史候选归因、权限漂移 |
| Stage3A2 AGY — scoped credential staging, symlink denial, settings exclusion | 1 | 离线：只验证数据准备；真实 stageAgyHome 仍先做 OS 准入 |
| Stage3A2 AGY — staged credentials and denied host reads/writes | 1 | 系统：实际凭据、读写边界 |

合计：6 项直接迁移；7 项仍含真实系统依赖，其中 2 项另外拆出了离线回归。

## CLI / Studio（原 48 项）

除实际凭据注入及 owner 启动快照用例外，以下测试均使用明确注册的 deterministic
Agent/Evaluator 数据夹具，保留原业务断言和实际 HTTP、NDJSON、RPC、SQLite / CAS
链路。完整 system profile 中这些迁移场景恢复使用原真实 Driver 子进程和假 CLI 文件，
不会使用合成 Agent 工具链证据。

| 原场景 | 展开数 | 分类 |
|---|---:|---|
| Starts compiler template, edits future fields, previews, compares and pins trace (Codex / AGY) | 2 | 离线 |
| Compiles inner-loop checkpoint, retries after authorization changes (Codex / AGY) | 2 | 离线 |
| Round-trips allowlisted asset paths in YAML, forks future work | 1 | 离线 |
| Redacts one startup policy snapshot and identifies attached owner | 1 | 系统：实际注入启动凭据及独立 owner 进程 |
| Compares router-only edits after generator completion (Codex / AGY) | 2 | 离线 |
| Isolates loop generator permissions from same-named enclosing nodes | 1 | 离线 |
| Compares/previews CallNode-nested adapters, auxiliary shells, shadowed routes | 1 | 离线 |
| Scopes branch permissions across iteration count / nested candidate call depth | 4 | 离线 |
| Uses only attributed ancestor attempts across edited fork-of-fork | 1 | 离线 |
| Pending attached AGY fails closed, compiled/frozen owner evidence accepted | 1 | 离线 |
| Omits alternate iterations on stop-only enclosing call | 1 | 离线 |
| Correlates nested call output ports and outcome edges | 1 | 离线 |
| Excludes overwritten shell producer attribution | 1 | 离线 |
| Detects nested evaluated-body candidate conflicts / no_valid_candidate | 1 | 离线 |
| Preserves gate-forwarded producers on pass and optional rejection | 1 | 离线 |
| Preserves shell ownership through call input/output pass-through | 1 | 离线 |
| Propagates nested loop candidate producer through carry | 1 | 离线 |
| Seeds ownership at post-router checkpoint | 1 | 离线 |
| Omits impossible target exits after known synchronous target hit | 1 | 离线 |
| Preserves existing candidate when optional gate input is absent | 1 | 离线 |
| Freezes upstream Codex policy for inputMap candidates (aux shell true/false) | 2 | 离线 |
| Matches deterministic best-evaluated exits for low/inherited/rejected scores | 1 | 离线 |
| Includes next iteration when stop-only round can abort at gate | 1 | 离线 |
| Replaces earlier shell candidate on guaranteed optional gate input | 1 | 离线 |
| Distinct frozen report exit alternatives (two score/threshold configurations) | 2 | 离线 |
| Includes abort-reachable iterations when router fails on missing parameter | 1 | 离线 |
| Preserves guaranteed presence through chained optional gates and feedback | 1 | 离线 |
| Short-circuits matching router rule before incompatible rule | 1 | 离线 |
| Excludes loop exit on mismatched concrete candidate pointer | 1 | 离线 |
| Narrows inner evaluated winner to matching Codex producer | 1 | 离线 |
| Preserves seeded carry across abort, replaces shell candidate | 1 | 离线 |
| Preserves cross-branch candidate/report mismatches through graph join | 1 | 离线 |
| Rejects mismatched frozen baseline before first iteration | 1 | 离线 |
| Excludes frozen report on different evaluation spec | 1 | 离线 |
| Rejects frozen report after overwrite of candidate with identical bytes | 1 | 离线 |
| Excludes frozen report with mismatched inherited attribution | 1 | 离线 |
| Preserves parent candidate through spilled call/loop outcome mappings | 2 | 离线 |
| Excludes overwritten shell candidate through spilled call/loop outcomes | 2 | 离线 |

合计：47 项迁移、1 项保留。参数化展开及原断言保留。

## CLI 其他（原 8 项）

| 原场景 | 展开数 | 分类与处理 |
|---|---:|---|
| Benchmark A — four fixed real-compiler rounds and durable winner recovery | 1 | 系统：真实编译和候选测量 |
| Benchmark A — mock Codex / actual compiler timing | 1 | 系统：真实 Agent 进程、候选编译计时 |
| Benchmark B — fork from prepare_baseline / B, exact attribution and immutable prefix | 2 | 离线：真实协议、事件 replay、工作区快照、重启比较 |
| Stage3A1 — configured owner policy (stdio / Web) | 2 | 拆分：权限拒绝和接受、比较各新增离线回归；验证器真实进程凭据隔离保留 |
| Templates — edited YAML/local input, confirmed Agent submit and summary | 1 | 离线：实际 CLI parse、上传、确认、输出格式，经 fixture RPC |
| Templates — compiler router threshold and generated run ID | 1 | 离线：实际 CLI、router 和固定等价测量 |

合计：4 项迁移、4 项保留（其中 2 项拆出离线业务回归）。

## 保留 OS 门禁的 12 项

- [os-agent] **4 项**：Codex Debug 凭据/文件系统；AGY Debug 凭据/读写；Studio
  真实启动凭据快照和 owner；Benchmark A 真实 Agent + 候选编译。
- [os-candidate] **8 项**：Stage2B 的五项实际编译、读写、凭据或不可用工具链；
  Benchmark A 真实候选四轮；Stage3A1 stdio/Web 的两项真实 verifier 环境边界。

审计汇总：69 = 57 直接迁移 + 12 真正需 OS 的系统用例。另新增 4 项从混合测试拆出的
业务回归，并新增 1 项 synthetic host 不启动 Agent、真实宿主仍拒绝的边界测试。
