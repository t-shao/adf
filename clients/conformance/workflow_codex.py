"""Owner-local Codex profile with the stock offline test executable."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))
from adf_client import Client, RpcError  # noqa: E402

node, cli, registry, directory = sys.argv[1:]
command = [node, cli, "serve-stdio", "--registry", registry, "--data-dir", directory]
with Client.open(command, {"name": "Codex fixture", "version": "1", "language": "python"}) as client:
    assert client.initialized["capabilities"]["workflow"] == "adf.workflow/v1"
    submit = {"profile": "triage", "idempotencyKey": "codex-stdio"}
    try:
        client.call("workflow.submit", {**submit, "runners": {"codex": {"executable": "/tmp/not-owner-chosen"}}})
    except RpcError as error:
        assert error.data["code"] == "invalid_params", error.data
    else:
        raise AssertionError("Client could override owner executable")
    started = client.call("workflow.submit", submit)
    run_id = started["runId"]
    pending = started["status"]["approval"]
    assert pending["value"]["kind"] == "agent_execution"
    assert pending["value"]["runner"] == {"id": "codex", "version": 1}
    assert pending["value"]["prompt"] == "Read reproduction and write diagnosis."
    assert pending["value"]["memories"] == ["Use only the fixture input."]
    args = {"runId": run_id, "approval": pending["id"], "outcome": "approve", "idempotencyKey": "first"}
    accepted = client.call("workflow.decide", args)
    assert client.call("workflow.decide", args) == accepted
    approval = accepted["approval"]
    assert approval["diagnosis"]["digest"]
    assert client.call("workflow.status", {"runId": run_id}) == accepted
    print(json.dumps({"approved": True, "runId": run_id}))
