"""Check the review, optional advice, evidence, and autonomous statistics of the repair example."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "examples/autonomous-runs"))
from run import adf, CLI, register_repair, repair, write  # noqa: E402

root = Path(sys.argv[1])
registry = root / "registry.json"
write(registry, {})
register_repair(CLI, registry)
original = repair(root)


def review(client, name):
    if name == "original":
        run_id = original["runId"]
    else:
        result = client.run(profile="repair", inputs={"pattern": r"[A-z]\w*"}, idempotency_key=name,
                            metadata={"component": "lexer", "issue": name}, budget={"rounds": 1})
        run_id = result["runId"]
    request = client.status(run_id)["approval"]
    diagnosis = client.artifact(run_id, request["diagnosis"]["digest"]).decode()
    if "A 到 z 的连续区间包含标点" not in diagnosis:
        raise ValueError("Unexpected tokenizer diagnosis")
    if name == "guided":
        client.suggest(run_id, "限制为 ASCII", idempotency_key="advice")
    decision = dict(approval=request["id"], outcome="approve", idempotency_key="approve-" + name)
    result = client.decide(run_id, **decision)
    if client.decide(run_id, **decision) != result:
        raise ValueError("Duplicate approval changed the result")
    history = client.rounds(run_id)
    if history["partial"]:
        raise ValueError("Unverified history")
    artifact = result["delivery"].get("artifact")
    output = client.artifact(run_id, artifact).decode().strip() if artifact else None
    return [result["status"], [item["verdict"] for item in history["rounds"]], output]


with adf.Client.local(workspace=root / "state", executable=CLI) as client:
    results = [review(client, name) for name in ("original", "limited", "guided")]
    print(json.dumps([results, client.analyze(original["view"])]))
