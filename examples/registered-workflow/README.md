# 从自己的宿主启动外部工作流

这个示例检查一段文本的字节数，等待人工确认，再由获准的命令复制文件。拒绝后直接结束。只需在仓库根目录完成 `pnpm install --frozen-lockfile` 和 `pnpm build`，无需模型账号。

## 在工作台运行

在仓库根目录执行以下命令，保留终端中的 `demo` 和 `state` 变量。

```sh
demo=examples/registered-workflow
state=$(mktemp -d)/runs
node "$demo/host.mjs" web --registry "$demo/profiles.json" --data-dir "$state" \
  --allow-run --allow-decisions --allow-resume --allow-cancel
```

在本机打开终端打印的私有网址。打开「文本导出」查看分支和执行器，启动预设。确认后下载 `export.txt`，内容应为 `Hello ADF`。可再运行一次并拒绝，检查第二次运行没有交付文件。按 Ctrl+C 关闭服务，再用同一目录启动可回看记录。

## 用 Python 提交，用 CLI 确认

复用上面的目录和宿主入口。客户端只提交已登记的 profile 和操作数据。

```sh
PYTHONPATH=clients/python python3 - "$demo" "$state" <<'PY'
import sys
from adf_client import Client

demo, state = sys.argv[1:]
with Client.local(workspace=state, registry=f"{demo}/profiles.json",
                  executable=["node", f"{demo}/host.mjs"]) as client:
    task = client.run(profile="export", idempotency_key="export-1")
    run = task["runId"]
    status = client.status(run)
    print(run, status["status"], status.get("approval"))
PY
```

核对请求，将 `RUN` 和 `APPROVAL` 分别换成上一步的运行 ID 和 `approval.id`。同一次操作重试时保留原幂等键。

```sh
node "$demo/host.mjs" decide --registry "$demo/profiles.json" --data-dir "$state" \
  --run-id RUN --approval APPROVAL --outcome approve --idempotency-key export-1-decision
node "$demo/host.mjs" status --registry "$demo/profiles.json" --data-dir "$state" --run-id RUN
```

两次都应显示 `verified`。在 Python 中用 `client.artifact(run, status["delivery"]["artifact"])` 读取文件，先用 `client.status(run)` 刷新状态。

## 换成自己的图

- [host.mjs](host.mjs) 是受信的本机入口。保留 `executeCli`，换成自己的 `StateGraph` 和验证逻辑。图的节点、条件和边只定义一次。
- [preset.yaml](preset.yaml) 选择工作流 ID 和版本，并固定输入与预算。[profiles.json](profiles.json) 将它与宿主的 [policy.json](policy.json) 绑定。策略只授权示例的复制节点。
- 改图或验证逻辑时更新 `revision`，保留历史版本对应的宿主。更换执行节点后用 `node "$demo/host.mjs" describe --registry "$demo/profiles.json" --profile export` 核对程序与节点摘要，由宿主所有者审核授权。
- [接入契约](../../docs/design/workflow-host.md#登记本机适配器) 说明了恢复、交付验证、指标和历史记录的权限边界。
