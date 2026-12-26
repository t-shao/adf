"""Exercise the built owner launcher without importing any test-only host implementation."""
import json
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(root / "clients" / "python"))
from adf_client import Client, RpcError

example = root / "examples" / "registered-workflow"
registry = example / "profiles.json"
workspace = Path(sys.argv[2]) / "runs"
executable = [sys.argv[1], str(example / "host.mjs")]
options = dict(workspace=workspace, registry=registry, executable=executable)


def cli(action, *args):
    command = [*executable, action, "--registry", registry, "--data-dir", workspace, *args]
    return json.loads(subprocess.check_output(command))


with Client.local(**options) as client:
    submitted = client.run(profile="export", idempotency_key="first")
    run_id = submitted["runId"]
    assert "cancellation" not in client.initialized["capabilities"]
    try:
        client.call("workflow.cancel", {"runId": run_id})
        raise AssertionError("Cancellation was not enabled")
    except RpcError as error:
        assert error.code == -32601  # method_not_found

pending = cli("status", "--run-id", run_id)
assert pending == submitted["status"]
approval = pending["approval"]["id"]
assert pending["approval"]["value"]["title"] == "确认导出"
done = cli("decide", "--run-id", run_id, "--approval", approval, "--outcome", "approve",
           "--idempotency-key", "publish")
assert done["status"] == "verified"

with Client.local(**options, allow_cancel=True) as client:
    assert client.status(run_id) == done
    assert client.decide(run_id, approval=approval, outcome="approve",
                         idempotency_key="publish") == done
    assert client.artifact(run_id, done["delivery"]["artifact"]) == b"Hello ADF"
    second = client.run(profile="export", idempotency_key="second")["runId"]
    assert client.resume(second)["status"] == "waiting_approval"
    assert client.cancel(second)["status"] == "cancelled"
    assert client.status(second)["status"] == "cancelled"
