"""Verify against the frozen test records and independently authored expectations."""

import json
from pathlib import Path
import sys


def read(path):
    return json.loads(Path(path).read_text())


def validate(original, expected, candidate):
    if not isinstance(candidate, dict) or set(candidate) != {"delivered", "quarantined"}:
        return "Invalid output schema"
    if any(not isinstance(candidate[port], list) for port in ("delivered", "quarantined")):
        return "Invalid output lists"

    source = {record["id"]: record for record in original}
    required = expected["required"]
    permitted = {**required, **expected["recoverable"]}
    seen = set()
    shipped = set()
    for port in ("delivered", "quarantined"):
        for record in candidate[port]:
            if not isinstance(record, dict) or not isinstance(record.get("id"), str):
                return "Invalid record in output"
            record_id = record["id"]
            if record_id not in source or record_id in seen:
                return "Unknown or duplicate record"
            seen.add(record_id)
            if port == "quarantined":
                if record != source[record_id]:
                    return "Quarantined payload changed"
            else:
                if record_id not in permitted or record != {"id": record_id, "title": permitted[record_id]}:
                    return "Incorrect title mapping or forbidden delivery"
                shipped.add(record_id)
    if seen != set(source) or not set(required).issubset(shipped):
        return "Missing record or standard ticket"
    return None


candidate_path, inputs_path, expected_path, output_path = sys.argv[1:]
candidate = read(candidate_path)
reason = validate(read(inputs_path), read(expected_path), candidate)
if reason is None:
    measurement = {
        "hardGatePassed": True,
        "metrics": {
            "delivered_count": len(candidate["delivered"]),
            "quarantined_count": len(candidate["quarantined"]),
        },
    }
else:
    measurement = {
        "hardGatePassed": False,
        "metrics": {},
        "failureCategory": "correctness_failed",
        "summary": reason,
    }
Path(output_path).write_text(json.dumps(measurement) + "\n")
