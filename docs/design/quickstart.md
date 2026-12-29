# 跑通一次本机审批

[README](../../README.md) · [外部工作流接入指南](../guides/external-workflows.md) · [模板配置与恢复](workflow-host.md) · [架构](../architecture/overview.md)

用独立样例 [`examples/bug-triage`](../../examples/bug-triage/README.md) 走完复现、诊断、人工审核、修复和验证。示例把文本 `bad` 改成 `fixed`，用固定的 Python 命令模拟各步骤。只需完成仓库构建并安装 Python 3，无需模型账号、工单示例依赖或 Agent 沙箱。这条路径可以验证宿主状态和审批，不能验证不受信代码的隔离。

## 1. 准备配置和宿主策略

在仓库根目录用同一个终端执行。先审阅配置中的四个步骤。普通 Shell 使用宿主权限，**只为这里写死的命令生成授权，切勿批量批准外部配置**。示例直接调用独立样例 [bug-triage/workflow.mjs](../../examples/bug-triage/workflow.mjs) 的 `bind()` 生成对应节点摘要。

```bash
demo="$(mktemp -d)"
node --input-type=module - "$demo" <<'JS'
import { writeFileSync } from 'node:fs'
import { computeCanonicalDigest } from './packages/kernel/dist/index.js'
import { hostPython } from './packages/runtime/dist/index.js'
import { TemplateAssets } from './packages/cli/dist/templates/assets.js'
import { bugTriageWorkflow } from './examples/bug-triage/workflow.mjs'

const directory = process.argv[2]
const executable = hostPython()
function python(script, ...ports) {
  return { executable, args: ['-c', 'import sys\nfrom pathlib import Path\n' + script, ...ports] }
}
const copy = 'Path(sys.argv[2]).write_bytes(Path(sys.argv[1]).read_bytes())'
const verify = `try:
    text = Path(sys.argv[1]).read_text()
except Exception:
    sys.exit(2)
sys.exit(text != "fixed")`
const parameters = {
  reproduce: python(copy, '{{input.source}}', '{{output.reproduction}}'),
  diagnose: {
    runner: 'shell-exec',
    command: python(copy, '{{input.reproduction}}', '{{output.diagnosis}}'),
  },
  fix: {
    runner: 'shell-exec',
    command: python('Path(sys.argv[1]).write_text("fixed")', '{{output.candidate}}'),
  },
  verify: python(verify, '{{input.candidate}}'),
}
const template = {
  template: bugTriageWorkflow.id,
  revision: bugTriageWorkflow.revision,
  budget: { maxIterations: 1 },
  input: { text: 'bad' },
  parameters,
}
const nodes = bugTriageWorkflow.bind(parameters, new TemplateAssets({}))
const trustedExecution = Object.values(nodes).map(node => ({
  runner: node.runner,
  nodeDigest: computeCanonicalDigest(node),
}))
writeFileSync(directory + '/template.yaml', JSON.stringify(template, null, 2))
writeFileSync(directory + '/owner.json', JSON.stringify({ trustedExecution }, null, 2))
JS
```

生成的 JSON 也是合法的 YAML。策略绑定展开后的节点摘要，包括端口与 Runner 配置。更改命令后需要重新审核，已有运行仍绑定原策略。

## 2. 启动并查看诊断

```bash
host=examples/bug-triage/host.mjs
state="$demo/state"
policy="$demo/owner.json"
node "$host" run --config "$demo/template.yaml" --data-dir "$state" --policy "$policy"
node "$host" status --data-dir "$state" --policy "$policy" > "$demo/status.json"
cat "$demo/status.json"
```

应看到 `status: "waiting_approval"` 和两条 `completed` 回执。此时修复还没有执行。下面从本次运行的内容寻址存储读取审批附件（诊断结果），应为 `bad`。审批使用外层 `approval.id`，它标识这次暂停。

```bash
approval=$(node -p 'require(process.argv[1]).approval.id' "$demo/status.json")
digest=$(node -p 'require(process.argv[1]).approval.artifact.digest' "$demo/status.json")
cat "$state/blobs/sha256/${digest:0:2}/$digest"
echo
```

## 3. 确认后批准

```bash
node "$host" decide --data-dir "$state" --policy "$policy" --approval "$approval" --outcome approve
```

本例直接返回 `verified`、`outputs`（含 `candidate` 交付摘要）和四条完成回执。改用 `reject` 会以 `rejected` 结束，只保留前两步的回执。试另一条分支时请用新的 `state` 路径。若命令返回前终端断开，先用 `status` 核实已提交的决定和任务，再按[恢复指南](workflow-host.md#workflow-host-cli)操作。

需要图形界面时，可在同一终端执行以下命令，打开打印的本机链接。链接包含会话令牌，请勿分享。按 Ctrl+C 停止服务。

```bash
node "$host" web --data-dir "$state" --policy "$policy"
```
