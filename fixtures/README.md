# ADF Golden Acceptance Fixtures

本目录存放 Stage 1 及后续阶段的黄金验收夹具与标准 Agent Driver 模板：

- `templates/`：目标导向编译器寻优模板、个人 SDD/问题定位 Workflow 模板与双模式融合模板（`wf.ir/v1`）
- `scenarios/`：标杆 A（四轮寻优 `1.10× → 0.95× → 1.35× → 编译失败` 交付 `C3`）、标杆 B（Loop 内检查点隔离 Fork + 手写 RSI 提案对照）、外层轮次打断、菱形分支汇合、竞态停写与逐批重启重放夹具
- `invalid-bundles/`：静态校验器负向夹具（图内环、超深子图嵌套、菱形入边必填输入不满足全路径交集、缺失 outcome 路由、`best_evaluated` 配置不完整等）
