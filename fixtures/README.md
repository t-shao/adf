# ADF Golden Acceptance Fixtures

本目录存放 Stage 1 及后续阶段的黄金验收夹具与标准 Agent Driver 模板：

- `templates/`：目标导向编译器寻优模板、个人 SDD/问题定位 Workflow 模板与双模式融合模板（`wf.ir/v1`）
- `scenarios/`：标杆 A（四轮寻优 `1.10× → 0.95× → 1.35× → 编译失败` 交付 `C3`）、标杆 B（Loop 内检查点隔离 Fork + 手写 RSI 提案对照）、外层轮次打断、菱形分支汇合、竞态停写与逐批重启重放夹具
- `invalid-bundles/`：静态校验器负向夹具（图内环、超深子图嵌套、菱形入边必填输入不满足全路径交集、缺失 outcome 路由、`best_evaluated` 配置不完整等）

## Stage 1 可执行黄金夹具

| 文件 | 内容 |
| --- | --- |
| `templates/kernel.ts` | IR 构造器、不可变产物/评测报告、真实 SHA-256 摘要和模拟编译信封 |
| `scenarios/benchmarks.ts` | 寻优（M-A/M-B）、嵌套 SDD（M-C）、复用 Call（M-D）模板 |
| `scenarios/driver.ts` | 逐信号事件流测试驱动：批次增量归约与全量 JSON 持久化重放深相等，并比较后续推进完整结果 |
| `scenarios/digest-vectors.ts` | 由 Python `hashlib.sha256` 独立生成的 Canonical JSON UTF-8 黄金摘要 |
| `invalid-bundles/static.ts` | 菱形必达分析、可选输出类型遮蔽及非法 DAG/Loop/Call 反例 |

执行 `pnpm --filter @adf/kernel test`。测试位于
`packages/kernel/tests/golden.test.ts`（M-A ～ M-D、T-01 ～ T-16）
、`packages/kernel/tests/replay.test.ts`（T-17、摘要及运行态输入校验）和
`packages/kernel/tests/verifier-regressions.test.ts`（Verifier 归因、JSON 域、映射及跨代 Fork 回归）。
`pnpm typecheck` 同时检查内核、测试与夹具；夹具和 Vitest 不参与内核发布构建。
