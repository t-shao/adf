# ADF Repository Engineering Guide

本仓库是 **ADF（Agent Driver Framework）** 的 monorepo。所有人类开发者与 AI 编码代理在改动代码前均须遵守以下约束：

## 1. 核心架构基准
- 产品蓝图：`docs/prd/agent-driver-v1.md`
- 架构概设：`docs/architecture/agent-driver-v1.md`
- Stage 1 内核详设：`docs/design/stage1-kernel-spec.md`
- 编码与可读性规范：`docs/engineering/coding-standards.md`

## 2. 铁律
- **`packages/kernel` 零外部运行时依赖**：`dependencies` 必须为 `{}`；`packages/kernel/src/` 内严禁 `node:*` 导入、`Date.now()`、`Math.random()` 或全局 `crypto`。
- **代码可读性第一**：禁止代码压缩/高尔夫风格，禁止使用晦涩单字母变量指代核心领域对象（统一使用 `facts`、`graph`、`node`、`activation`、`attempt`、`loop`、`frame`、`port`、`spec` 等清晰命名），每行单语句，拆分长函数。
- **行为与规格对齐**：修改公开契约或状态机规则时必须同步更新对应规格文档与回归测试。

## 3. 提交前必须通过的检查命令
```bash
pnpm check        # Biome format check + lint
pnpm typecheck    # 严格 TypeScript 类型检查（含测试与夹具）
pnpm build        # 编译产物构建
pnpm test         # 全量 Vitest 确定性与回归测试
```
