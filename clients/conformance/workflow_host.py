"""Real local workflow host, unmodified Python client, and dropped committed replies."""
import base64
import json
from pathlib import Path
import sqlite3
import sys
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "python"))
from adf_client import Client, RpcError, verify_blob  # noqa: E402

node, cli, registry, directory = sys.argv[1:]
command = [node, cli, "serve-stdio", "--registry", registry, "--data-dir", directory]
info = {"name": "workflow host conformance", "version": "1", "language": "python"}


def rpc_fault(client, method, params, code):
    try:
        client.call(method, params)
    except RpcError as error:
        assert error.data["code"] == code, (error.data, code)
    else:
        raise AssertionError(f"Expected {code}")


def lose_response(method, params):
    with Client.open([sys.executable, str(HERE / "stdio_fault.py"), f"drop-{method}", *command], info) as relay:
        assert relay.initialized["capabilities"]["workflow"] == "adf.workflow/v1"
        try:
            relay.call(method, params)
        except ValueError as error:
            assert "Missing, truncated or oversized response frame" in str(error)
        else:
            raise AssertionError(f"Response for {method} was not dropped")


def attempts(run_id):
    path = Path(directory) / "runs" / run_id / "receipts.sqlite"
    with sqlite3.connect("file:" + quote(str(path)) + "?mode=ro", uri=True) as database:
        return database.execute("SELECT attempt_id,launch_token FROM process_receipts ORDER BY execution_seq").fetchall()


submit = {"profile": "triage", "idempotencyKey": "acceptance"}
lose_response("workflow.submit", submit)
with Client.open(command, info) as cli_client:
    assert cli_client.initialized["driverVersion"] == "workflow-host/v1"
    assert "nativeWorkflow" not in cli_client.initialized["capabilities"]
    rpc_fault(cli_client, "native.submit", submit, "method_not_found")
    accepted = cli_client.call("workflow.submit", submit)
    run_id = accepted["runId"]
    assert accepted["engine"] == "langgraph"
    assert accepted["status"]["status"] == "waiting_approval"
    assert cli_client.call("workflow.submit", submit) == accepted
    rpc_fault(cli_client, "workflow.submit", {**submit, "profile": "alternate"}, "idempotency_conflict")
    rpc_fault(cli_client, "workflow.submit", {**submit, "config": "/tmp/injected"}, "invalid_params")
    before = attempts(run_id)
    assert len(before) == 2
    decision = {"runId": run_id, "approval": accepted["status"]["approval"]["id"],
                "outcome": "approve", "idempotencyKey": "approval"}

lose_response("workflow.decide", decision)
with Client.open(command, info) as cli_client:
    final = cli_client.call("workflow.decide", decision)
    assert final["status"] == "verified"
    assert cli_client.call("workflow.decide", decision) == final
    rpc_fault(cli_client, "workflow.decide", {**decision, "outcome": "reject"}, "idempotency_conflict")
    rpc_fault(cli_client, "workflow.decide", {**decision, "idempotencyKey": "new-key"}, "stale_conflict")
    assert cli_client.call("workflow.status", {"runId": run_id}) == final
    assert cli_client.call("workflow.resume", {"runId": run_id}) == final
    assert len(list((Path(directory) / "runs").iterdir())) == 1
    after = attempts(run_id)
    assert len(after) == 4 and before == after[:2]
    sha = next(item["ref"]["digest"] for item in final["outputs"] if item["kind"] == "candidate")
    artifact = cli_client.call("workflow.artifact", {"runId": run_id, "digest": sha})
    data = base64.b64decode(artifact["contentBase64"], validate=True)
    verify_blob(data, sha, artifact["byteLength"])
    assert data == b"fixed"
    rpc_fault(cli_client, "workflow.artifact", {"runId": run_id, "digest": "0" * 64}, "blob_not_found")

print(json.dumps({"engine": "langgraph", "replayed": ["submit", "decide"],
                  "runs": 1, "attempts": len(after), "artifactVerified": True}))
