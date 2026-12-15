# 离线接入记录：通过

本次运行使用 PyPI 安装的真实 `gepa==0.1.4`，不调用外部模型。GEPA 从 ADF
开发评测回调取得分数，通过官方 `custom_candidate_proposer` 产生不同于基线的
Prompt。宿主重建 Bundle，先将完整 `EvolutionProposal` 写入 CAS，再绑定
`dev-2` 证据，从验收的同一个 B 检查点双 Fork。对每对 Fork，节点 C 读取同一份
标杆 A 原始源码。夹具没有运行候选 C++，下表数字不是速度实测。

| 场景 | 开发基线 → 提案 | 验收结果 | 开发 / 反思 / 验收基线 / 验收提案 |
| --- | ---: | --- | --- |
| 改善 | 2 → 3 | `accept`，差值 +1 | 3 / 2 / 1 / 1 |
| 退化 | 2 → 1 | `reject`，差值 −1 | 3 / 2 / 1 / 1 |
| 实验摘要失配 | 复用改善/退化的实际 Runs | `comparable: false`，`experiment_binding_mismatch`，无 verdict | 未启动额外 Run |
| 硬验证失败 | 2 → 0 | 提案 `correctness_failed`，无有效入选报告，`comparable: false` | 2 / 2 / 1 / 1 |
| 无新 Prompt | 2 → — | `no_change`，不启动验收 | 1 / 2 / 0 / 0 |

- 退化场景中 GEPA 内部保留了原始 Prompt；宿主仍选择了两个同分的非基线 Prompt
  中最先产生的那个。因此没有把 GEPA 的内部 incumbent 错当成验收提案。
- 重启 Driver 后用相同参数复跑 `compare`，比对完整结果，并从 CAS 读取完整提案、
  候选和报告校验摘要。再次运行宿主时没有增加模型夹具执行次数或预算扣账。
- 预算测试逐次重开 SQLite，8 个开发槽及 2 个反思槽扣完后不能再扣；验收两槽
  仍各可独立扣一次。另一个用例在首次反思先持久扣账后中断，重启只使用第二个
  反思槽并完成验收。
- 仅写在验收数据里的标记未出现在 GEPA 的收发消息或 stderr/日志；验收
  manifest 摘要、原始源码摘要和夹具凭据也没有进入该子进程的消息。
- 专项入口 7 项全部通过；与标杆 B 两个已有检查点用例合跑共 9 项通过。
  真实版反思接口也用本地确定性回包验证了 GEPA 的 Prompt 格式化和提案提取。
- `pnpm check`、`pnpm typecheck`、`pnpm build` 和 `pnpm test:portable` 均通过；
  可移植回归共 469 项通过、12 项跳过。系统隔离测试未运行，不用离线通过代替。

[机器可读摘要](evidence/offline.json) 保留输入与两份夹具 manifest 摘要、Prompt、
提案、验收候选、报告及不匹配实验摘要。它来自一次实际离线执行；
临时目录和绝对可执行路径不纳入摘要交付，重跑时与路径相关的摘要可以不同。
