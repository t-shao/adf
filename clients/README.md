# ADF Python thin client

The standard-library client runs against the ADF Workflow Host. Historical
Driver protocol tests (C1–C4) run from the [pinned archive](../docs/engineering/legacy-archive.md).

### Local workflow host (default)

Start `adf serve-stdio --registry profiles.json --data-dir DIR`. The owner supplies the profile map, with
`{"triage":{"config":"triage.yaml","policy":"owner-policy.json"}}` for
example. Clients send only profile names and operation data, never config
paths, shell commands, uploaded graph modules or policy. The handshake uses `adf.rpc/v1` framing, client information and an optional
frame limit. It does not negotiate an IR version. The Python client checks
`initialize.capabilities.workflow == "adf.workflow/v1"` before calling these methods:

- `workflow.submit` takes `profile` and `idempotencyKey`. Profiles with a [task contract](../docs/design/workflow-host.md#按任务绑定输入) also accept `inputs`, `metadata` and `budget` when `capabilities.tasks == "adf.task/v1"`.
- `workflow.status` / `workflow.resume`: `runId`.
- `workflow.cancel` accepts `runId` only when the owner enables `serve-stdio --allow-cancel` and advertises `capabilities.cancellation == "adf.cancellation/v1"`. Use `Client.local(..., allow_cancel=True)` to opt in, then `client.cancel(run_id)`.
- `workflow.decide`: `runId`, `approval`, `outcome`, `idempotencyKey`.
- `workflow.artifact`: `runId`, `digest`; bounded inline data for a published output.

The [two-process example](../examples/autonomous-runs/run.py) creates an isolated local workspace.
Use one client per concurrent call. With no explicit registry, the client reads
`registry.json` next to the workspace directory. `executable` accepts a command name or a list
such as `["node", "packages/cli/dist/bin.js"]`. For a [registered external graph](../examples/registered-workflow/README.md),
use its owner launcher as `executable` for every connection. The launcher supplies the trusted
workflow implementation and revision. The client still selects a profile by name.

```python
import adf_client as adf

with adf.Client.local(workspace="demo/state", executable="adf") as client:
    run = client.run(profile="bytecode", inputs={"source": "x 0 + 2 4 * *"},
                     metadata={"suite": "u8", "case_id": "power", "wave": "v2"},
                     budget={"rounds": 2}, idempotency_key="u8.v2.power")
    status = run["status"]
    if status["delivery"]["state"] == "delivered":
        print(client.artifact(run["runId"], status["delivery"]["artifact"]))
```

The call returns the initial completion or interruption. Use `client.locate(key)`,
`client.status(run_id)`, `client.decide(...)` or `client.resume(run_id)` for later changes.
Replaying the initial submission returns the original response.

### Result views

When the host advertises `capabilities.views == "adf.view/v1"`, save a declarative
view, or query it without saving. A view never invokes the graph. Personal copies
created in the workbench have their own IDs. Both clients use the same grouping
and sorting rules. The browser uses opaque handles where the local client gets
a run ID.

```python
view = adf.View(title="Program size", group_by=["metadata.suite", "metadata.case_id"],
                compare_by="metadata.wave", filters={"profile": "bytecode"},
                columns=["outcome", "metrics.instructions", "usage.rounds"],
                sort={"field": "metrics.instructions", "direction": "asc"},
                chart={"metric": "metrics.instructions", "type": "bar"})
with adf.Client.local(workspace="demo/state") as client:
    saved = client.save_view(view)
    page = client.query(saved["id"], offset=0, limit=40)
    print(page["summary"], page["rows"])
```

The three methods are `workflow.save_view` with a versioned `view`,
`workflow.views` with no parameters and `workflow.query` with an optional definition
or saved ID in `view`, plus `offset` and `limit` (1–200). The wire form uses
`groupBy`, `compareBy` and `version: "adf.view/v1"`. With a grouping, set
`best_per_task=True` (`bestPerTask` on the wire) to highlight the best comparable
delivery before paging. Different inputs and pending or failed runs remain separate.
Use `summary.visible` for page counts and `summary.deliveredTasks` for task coverage.
This setting leaves the first-attempt analysis unchanged. See the
[view specification](../docs/design/workflow-host.md#成果视图) for supported fields.

### First attempts

With the `adf.analysis/v1` capability, use `client.analyze(view)` or
`client.analyze(saved["id"], pair=["v0", "v1"])` for a specific pair. Choose
stable grouping fields and a separate comparison field. Only identity filters
apply. Failures and guided runs stay in the denominator, retries and branches
have separate costs. Check `comparison.paired`, `measured` and `excluded`
before interpreting the mean relative gain. See the
[analysis rules](../docs/design/workflow-host.md#自主表现).

### Explore a previous round

```python
branch = client.fork(run_id, round=1, mode="state", budget={"rounds": 2},
                     idempotency_key="try-another-approach")
```

The `adf.exploration/v1` capability adds `workflow.fork`. Pass `runId`, `round`
(1-based within that run), `mode`, `idempotencyKey` and optionally `budget` or
`guidance={"text": "...", "role": "generate"}`. The owner declares supported
modes. A state branch keeps the selected history and frozen inputs. An artifact
branch starts from the candidate with a fresh context. Both allocate a new run,
return the same response shape as `run` and preserve the original. Retry with
the same key and parameters if necessary. See [historical exploration](../docs/design/workflow-host.md#历史探索).

### Round evidence

If the host advertises `adf.rounds/v1` and the owner opted in to `task.evidence`,
`client.rounds(run_id)` calls `workflow.rounds` with `runId`. Each completed
round includes a verdict, a candidate digest and whether it was selected at
that point. Optional fields include metrics, a strategy description with its
source, a baseline, an evaluation report and a verifier attachment. Use
`client.artifact(run_id, digest)` to retrieve a specific published file.
Check `partial` before drawing conclusions about a run. A candidate may have
failed even when the file is available. Only `status.delivery` confirms delivery.

### Suggestions while a run is active

The owner can declare `task.guidance` with an ordered list of Agent roles.
For example, `["fix","diagnose"]` defaults to the repair step. Use a second local
client while the first is running since stdio processes requests serially.

```python
message = client.suggest(run_id, "Preserve existing error messages.",
                         idempotency_key="feedback-1", role="fix")
inbox = client.status(run_id)["guidance"]
```

`workflow.suggest` requires `adf.guidance/v1`, `runId`, `text` (1–2048 UTF-8 bytes)
and `idempotencyKey`. Reuse that key to retry exactly the same message. A reply
acknowledges storage. Check `guidance.messages` by ID to see whether a subsequent
matching call actually received it. Calls already awaiting approval keep their
original inputs. Suggestions do not grant permissions or change Memory.

### Agent tasks

For agent tasks the host adds `"runners":{"codex":{"executable":"/absolute/path/to/codex"}}`
to the profile. Check `approval.value.kind == "agent_execution"` and inspect
`approval.value.runner` (ID and version) together with the requested task before deciding.

To view the same history, open `adf web --registry profiles.json --data-dir DIR --open`.
Optional profile fields `title` (up to 80 characters) and `description` (up to 320) are public display text.
Separate stdio clients may advance different runs concurrently. The workbench can
read or act while those clients stay connected, subject to [web permissions](../docs/design/workflow-host.md#本机工作台).
Use `workflow.locate` with the original `idempotencyKey` to find a registered
`runId` and `profile` after losing a connection. Registration alone does not
prove execution. Reconcile pending work with `workflow.status` before resuming.
A second writer for an active run receives `driver_busy`.
Both transports use the same bindings, receipts and private directory.

This local subprocess has one owner.
The conformance test drops a committed submit and approval reply, reconnects with the old
keys, and verifies one run, four supervised attempts and the artifact digest.
Event cursors and the legacy Inspector are not supported here.
