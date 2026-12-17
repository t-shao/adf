# Trusted-only 宿主执行部署

> Archive: this mode belongs to the legacy Driver. The native v1 entry does not accept it. Run these instructions only from the [pinned archive](legacy-archive.md).


## 何时使用

在普通 Linux、macOS 或 Docker 中运行**已审核的确定性数据工作流**，无需安装
Agent/Candidate 专用 OS 隔离后端。不需要 `--privileged`，不修改 seccomp 或宿主内核。
这不是任意命令执行或 Agent Full Access 模式。

**风险提示：** shell 工具运行于 Driver 的 OS 用户权限下，不具备 Attempt 级 OS sandbox。
独立 Attempt 工作目录、环境变量清理、进程监督及产物校验仍然生效，但不是 OS 隔离。
仅使用可信 OS 镜像、专用非 root 用户和独立数据目录；不要挂载宿主管理 socket、密钥或敏感目录。
宿主策略文件应由部署者管理，不应允许工作流或远程客户端改写。

## 启动方法

创建私有宿主配置 `policy.json`，例如：

```json
{
  "deployment": "trusted-only",
  "trustedBundles": ["<已审核的 Bundle 的 bundleDigest>"],
  "trustedExecution": [
    {
      "runner": { "id": "shell-exec", "version": 1 },
      "nodeDigest": "<已审核 Exec 节点的规范化 SHA-256>"
    }
  ]
}
```

将示意值换成实际 64 位小写十六进制摘要。Bundle 摘要使用框架的
`computeBundleDigest`，节点摘要使用 `computeCanonicalDigest(execNode)`。
纯 router 工作流可将 trustedExecution 设为空数组。空 trustedBundles 拒绝所有新工作流；
修改节点或图后必须重新审核确认摘要。禁止通配符。

在仓库构建产物上启动（已有 CLI 参数，不需要新启动器）：

```sh
chmod 600 policy.json
node packages/cli/dist-archive/legacy-bin.js serve-stdio --data-dir ./trusted-data --policy ./policy.json
# 或
node packages/cli/dist-archive/legacy-bin.js web --data-dir ./trusted-data --policy ./policy.json
```

Docker 中可使用同一命令，将策略只读挂载，将独立数据目录持久化。
无需设置特权容器或开放额外 capability。首次成功启动的 owner 持有唯一执行策略。
后续连接同一数据目录只连接该 owner，不能替换策略。启动时 stderr 给出风险提示，
RPC initialize 返回 deployment，Web 页面通过实际 owner 的响应显示模式。
CLI 和 Web 若明确指定 trusted-only 文件，却连到了 standard owner，会拒绝操作。
直接使用 stdio 协议的客户端须在 initialize 后核对 deployment，再发送业务请求。

## 第一版能力边界

| 功能 | trusted-only |
|---|---|
| 已批准的 Bundle、Router、Gate、Call、普通 Loop | 支持，须通过既有 IR 校验 |
| 已批准 `shell-exec@1` | 仅固定 `/bin/cp`（或 `/usr/bin/cp`）的输入文件到输出文件复制，或 `/bin/test`（或 `/usr/bin/test`）的 `-f` / `-s` 输入文件检查 |
| 数据产物 | text / json / file；文件名为简单相对文件名，参数精确引用物化的输入/输出，禁止直接指定宿主路径 |
| Codex、AGY、其他 Agent、Candidate、shell-evaluator、任意解释器和脚本、Git 产物 | 拒绝执行，即使摘要已批准 |
| Debug / Production | 均执行同一宿主准入检查；不改变原来的 Debug/Production 语义 |

例如复制节点的 config（节点自身还须声明所需的 inputs / outputs / outcomes）：

```json
{
  "executable": "/bin/cp",
  "args": ["{{input.source}}", "{{output.copy}}"],
  "inputFiles": { "source": "source.bin" },
  "outputSpecs": { "copy": { "kind": "file", "relativePath": "copy.bin" } },
  "successOutcome": "ok"
}
```

## 运行与恢复

- 新建 Run、Fork、执行预览、Submit/Retry、后续调度与恢复都遵循宿主策略。
  所有图都会被扫描，不能通过未走到的分支隐藏不支持的 Runner。
- 旧数据目录若包含不符合策略的未终结 Run 或待恢复 intent，trusted-only owner 拒绝启动，
  保留原始状态。请使用原部署处理原有运行，或为 trusted-only 使用独立数据目录。
- 可以查看旧终结 Run 的记录和事件；不能把不批准的旧工作流重新执行。
- 默认 `standard`（包括无策略文件的启动）完全保留既有执行路径，真实隔离预检与
  系统测试门禁不变。trusted-only 不作为 Agent/Candidate 的后备隔离实现。

## 验证

`packages/runtime/tests/trusted-only.test.ts` 覆盖策略解析、真实数据文件执行、
Production/Debug 双模式、拒绝任意命令/Agent/Candidate、禁止 RPC 切换配置、Fork/Preview
准入及旧数据目录恢复。 `packages/cli/tests/trusted-only.test.ts` 验证公开 Web owner 模式显示。
这些属于 Portable 测试，不依赖真实 Agent/Candidate 隔离。本次完整 Portable 回归：
460 通过、12 跳过、0 失败；check、build、typecheck 均通过。Linux 系统验收仍以
[真实隔离验收](linux-isolation-acceptance.md) 的 12 项系统测试为准。
