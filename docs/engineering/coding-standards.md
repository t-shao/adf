# ADF 工程编码规范与可读性基线

> **适用范围**：ADF 仓库 全部 TypeScript 源码、测试夹具与测试文件。
> **自动校验工具**：根目录统一采用 [Biome](../../biome.json)（格式化 + 静态 Lint）与严格 TypeScript（[tsconfig.base.json](../../tsconfig.base.json)）。

---

## 1. 架构与依赖硬边界

1. **`@adf/kernel`（Layer 1）零依赖铁律**：
   - `packages/kernel/package.json` 的 `dependencies` 必须保持为空对象 `{}`；
   - `packages/kernel/src/` 内禁止导入任何 Node 内置模块（`node:*`），禁止调用 `Date.now()`、`Math.random()`、全局 `crypto` 或任何外部 IO。
2. **单向依赖**：`Layer 3 (runtime / protocol / cli / web)` → `Layer 2 (plugins)` → `Layer 1 (@adf/kernel)`，严禁反向依赖。
3. **规格先行**：任何公开契约、事件结构或调度语义变更必须同步更新 `docs/design/` 中对应规格文档。

---

## 2. 排版与格式化（由 Biome 强制执行）

- 统一使用 `2` 空格缩进、单引号、强制分号、LF 换行、尾逗号（`all`），行宽上限 **100 列**；
- **严禁代码压缩风格**：
  - 每行至多一条语句，禁止用分号在同一行拼接多个赋值或 `if` 分支；
  - 禁止在一个 `const` / `let` 中用逗号同时声明多个变量（`useSingleVarDeclarator: error`）；
  - 控制流语句（`if` / `for` / `while` / `switch`）应优先使用清晰的块级大括号与提前返回（early return），避免深层嵌套三元表达式。
- 提交前必须全部通过：
  - `pnpm format:check`
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm build`
  - `pnpm test`

---

## 3. 命名与可读性约定

1. **拒绝晦涩缩写与单字母领域变量**：
   - 禁止用单字母命名核心业务对象（例如禁止用 `f/g/n/a/l/p/s/t/fr` 代替 `facts/graph/node/activation/attempt/loop/port/spec/tx/frame`）；
   - 尤其禁止在同一文件中把 `a` 同时用作 `activation` 与 `attempt`；
   - 例外：仅允许在极短的纯数学/加密算法（如 SHA-256 压缩轮内部变量）、纯数组排序回调 `(left, right)` 或循环索引 `i` 中使用短名。
2. **明确的函数与模块职责**：
   - 单个源文件应聚焦单一职责（例如内核按 `types` / `digest` / `utils` / `validator` / `reducer` / `engine` / `fork` 拆分），单个函数尽量保持在 50～80 行以内，超出时按语义拆分为具名纯辅助函数；
   - 优先使用显式参数传递的纯函数，避免通过长函数闭包共享可变游标状态（如外层可变 `graphDigest`/`nodeId`）。
3. **注释写“为什么”而非“做什么”**：
   - 为非显而易见的不变式、竞态防线与安全假设补充简短精准的注释（例如阶段 2 统一写锁授予顺序、历史归因只读继承与活跃 Attempt 隔离原因）。

---

## 4. 类型安全与测试质量

1. **严格 TypeScript**：遵循 `strict`、`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`；禁止在生产源码中使用 `any`（`noExplicitAny: error`）。
2. **精确断言**：测试中对空对象/空集合使用 `toStrictEqual({})` / `toStrictEqual([])`，禁止用会误绿的 `toMatchObject({})`；核心边界测试应覆盖拒绝返回码、零事件/零意图、精确 `idSeqAfter` 与 JSON 往返重放等价性。


## 跨平台约束

平台差异在 Runtime/宿主边界集中处理；Kernel 不感知 OS、不引入运行时依赖。
工具链用 owner 配置选择并冻结绝对路径和版本，不能把调用者提供的 PATH 当作执行授权；
安全隔离探测失败必须 fail closed。测试应区分纯逻辑、离线集成和真实系统隔离，
不得以测试替身替代安全证明。参见 [跨平台开发与测试](linux-compatibility.md)。
